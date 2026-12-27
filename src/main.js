// Point d'entrée Foundry : traduit les documents juste après leur création.
// Les hooks preCreate* sont synchrones, on traduit donc dans create* puis on
// met à jour le document (l'original est conservé dans les flags).

import { translateHtml, translateName, CACHE } from "./engine/pipeline.js";
import { setGlossary, setCorrectionsProvider, glossarySize, isKnownFrench } from "./engine/glossary.js";
import { detectLang } from "./engine/lang.js";
import { reportDocument, REPORT_URL } from "./report.js";
import { nmt, setCallbacks, loadCache, saveCache } from "./nmt/client.js";
import {
  watchInterface,
  unwatchInterface,
  loadInterfaceTranslations,
  translatedLabelAt,
  applyCorrection,
  initTooltips,
} from "./ui.js";

const ID = "truchement";
const t = (key) => game.i18n.localize(`TRUCHEMENT.${key}`);
const setting = (key) => game.settings.get(ID, key);
let nmtWarned = false;
const OPTS = {
  nmt,
  onError: (err) => {
    console.error(`${ID} | modèle de traduction indisponible`, err);
    if (nmtWarned) return;
    nmtWarned = true;
    ui.notifications.warn(t("Notify.ModelError"));
  },
};
// Pour un document, une panne du modèle arrête tout : mieux vaut une fiche en
// anglais, reprise plus tard, qu'une fiche marquée traduite et laissée à moitié.
class ModelError extends Error {}
const DOC_OPTS = {
  nmt,
  onError: (err) => {
    OPTS.onError(err);
    throw new ModelError(err?.message ?? String(err));
  },
};

// --- Réglages -------------------------------------------------------------

Hooks.once("init", () => {
  game.settings.register(ID, "enabled", {
    name: "TRUCHEMENT.Settings.Enabled.Name",
    hint: "TRUCHEMENT.Settings.Enabled.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });

  game.settings.register(ID, "onlyPlutonium", {
    name: "TRUCHEMENT.Settings.OnlyPlutonium.Name",
    hint: "TRUCHEMENT.Settings.OnlyPlutonium.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });

  game.settings.register(ID, "translateInterface", {
    name: "TRUCHEMENT.Settings.TranslateInterface.Name",
    hint: "TRUCHEMENT.Settings.TranslateInterface.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
  });

  // Corrections de libellés saisies par le MJ (Alt+clic), partagées dans le monde.
  game.settings.register(ID, "corrections", {
    scope: "world",
    config: false,
    type: Object,
    default: {},
  });

  game.settings.register(ID, "reportUrl", {
    name: "TRUCHEMENT.Settings.ReportUrl.Name",
    hint: "TRUCHEMENT.Settings.ReportUrl.Hint",
    scope: "world",
    config: true,
    type: String,
    default: REPORT_URL,
  });

  game.settings.register(ID, "showAltUnits", {
    name: "TRUCHEMENT.Settings.ShowAltUnits.Name",
    hint: "TRUCHEMENT.Settings.ShowAltUnits.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: applyAltUnitsClass,
  });
});

Hooks.once("ready", () => {
  applyAltUnitsClass(setting("showAltUnits"));
  loadCache(CACHE);
  setCorrectionsProvider(() => setting("corrections") ?? {});
  OPTS.ready = loadGlossary();
  initTooltips();
  if (setting("translateInterface")) loadInterfaceTranslations();
  resumeInterrupted();

  // Premier usage : le modèle (~75 Mo) se télécharge, on prévient une fois.
  let warned = false;
  // Notification seulement pour un vrai téléchargement (pas quand le modèle
  // vient du cache).
  setCallbacks({
    download: () => {
      if (warned) return;
      warned = true;
      ui.notifications.info(t("Notify.Downloading"));
    },
    ready: ({ downloaded, cache } = {}) => {
      console.log(`${ID} | modèle prêt (${downloaded ? "téléchargé" : "depuis le cache"}, cache ${cache})`);
      if (downloaded) ui.notifications.info(t("Notify.Ready"));
    },
  });

  game.modules.get(ID).api = { translateDocument, toggleDocument, retranslateDocument, revertDocument, stateOf, translateHtml };
});

function applyAltUnitsClass(show) {
  document.body.classList.toggle("truchement-hide-alt", !show);
}

// --- Détection ------------------------------------------------------------

function shouldTranslate(doc, userId) {
  if (userId !== game.user.id) return false; // un seul client traduit
  const skip = (why) => (console.log(`${ID} | « ${doc.name} » ignoré : ${why}`, doc.flags), false);
  if (!setting("enabled")) return skip("traduction désactivée");
  if (doc.getFlag(ID, "translated")) return skip("déjà traduit");
  if (setting("onlyPlutonium") && !doc.flags?.plutonium) return skip("pas de flags Plutonium");
  return true;
}

// --- Traduction d'un document ---------------------------------------------

// Champs HTML à traduire selon le type de document.
const HTML_FIELDS = {
  Item: ["system.description.value"],
  Actor: [
    "system.details.biography.value",
    // Textes libres des traits (le reste de la fiche est traduit par Foundry/dnd5e)
    "system.traits.languages.custom",
    "system.attributes.senses.special",
    "system.traits.di.custom",
    "system.traits.dr.custom",
    "system.traits.dv.custom",
    "system.traits.ci.custom",
  ],
};

// Renvoyé quand le document a changé pendant la traduction (import en cours) :
// rien n'est écrit, la traduction sera relancée.
const STALE = Symbol("stale");

// Le document est-il déjà en français ? (compendium traduit, Babele, saisie FR)
// La langue des descriptions décide ; sans description, celle du nom.
// --- Compendiums déjà traduits ----------------------------------------------
// Un document qui vient d'un compendium traduit (même en partie) est ignoré
// en entier : on ne touche pas au travail de quelqu'un d'autre.

const PACK_LANG = new Map(); // id du compendium → "fr" | "en" | null

function sourcePackId(doc) {
  const src = doc._stats?.compendiumSource ?? doc.flags?.core?.sourceId;
  if (typeof src !== "string" || !src.startsWith("Compendium.")) return null;
  return src.split(".").slice(1, 3).join(".");
}

// Langue d'un compendium, d'après les noms de son index (assez de mots pour trancher).
function packLang(packId) {
  if (PACK_LANG.has(packId)) return PACK_LANG.get(packId);
  let lang = null;
  try {
    const babele = game.babele?.translations ?? game.babele?.packs;
    const mapped = Array.isArray(babele)
      ? babele.some((tr) => tr?.collection === packId)
      : typeof babele?.has === "function" && babele.has(packId);
    if (mapped) lang = "fr";
    else {
      const names = [...(game.packs.get(packId)?.index ?? [])].slice(0, 200).map((e) => e.name).join(" ");
      lang = detectLang(names);
    }
  } catch (err) {
    console.warn(`${ID} | langue du compendium ${packId} indéterminée`, err);
  }
  PACK_LANG.set(packId, lang);
  return lang;
}

function fromTranslatedCompendium(doc, fields) {
  const packId = sourcePackId(doc);
  if (!packId) return null;
  if (packLang(packId) === "fr") return `compendium traduit (${packId})`;
  // Traduction partielle : un seul champ en français suffit.
  const pieces = [doc.name, ...fields.map((p) => foundry.utils.getProperty(doc, p))].filter((v) => typeof v === "string" && v);
  if (pieces.some((v) => isKnownFrench(v) || detectLang(v) === "fr")) {
    PACK_LANG.set(packId, "fr");
    return `compendium en partie traduit (${packId})`;
  }
  return null;
}

function alreadyFrench(doc, fields) {
  // Babele pose sa marque même quand il n'a changé que des unités : il faut un
  // nom ou une description réellement traduits.
  const babele = doc.flags?.babele;
  if ((babele?.translated || babele?.hasTranslation) && babele.originalName !== doc.name) return "traduit par Babele";
  const compendium = fromTranslatedCompendium(doc, fields);
  if (compendium) return compendium;
  const text = fields.map((p) => foundry.utils.getProperty(doc, p)).filter((v) => typeof v === "string").join(" ");
  const lang = detectLang(text);
  if (lang === "fr") return "description en français";
  if (lang === "en") return null;
  if (isKnownFrench(doc.name) || detectLang(doc.name) === "fr") return "nom en français";
  return null;
}

async function translateFields(doc, fields) {
  const french = alreadyFrench(doc, fields);
  if (french) {
    console.log(`${ID} | « ${doc.name} » ignoré : déjà en français (${french})`);
    return null;
  }
  const update = {};
  const original = {};
  // Photo des textes source, pour vérifier à la fin qu'ils n'ont pas bougé.
  const before = { name: doc.name };
  for (const path of fields) before[path] = foundry.utils.getProperty(doc, path);

  const frName = await translateName(doc.name, DOC_OPTS);
  if (frName && frName !== doc.name) {
    update.name = frName;
    original.name = doc.name;
  }

  for (const path of fields) {
    const html = foundry.utils.getProperty(doc, path);
    if (!html) continue;
    const { html: fr } = await translateHtml(html, DOC_OPTS);
    if (fr !== html) {
      update[path] = fr;
      original[path] = html;
    }
  }

  for (const [path, value] of Object.entries(before)) {
    if (foundry.utils.getProperty(doc, path) !== value) {
      console.log(`${ID} | « ${doc.name} » a changé pendant la traduction, on recommence plus tard`);
      return STALE;
    }
  }

  if (!Object.keys(update).length) return null;
  // Les deux versions sont conservées pour pouvoir basculer de l'une à l'autre.
  const translation = { ...update };
  update[`flags.${ID}`] = { translated: true, showing: "fr", original, translation };
  return update;
}

// Glossaire livré avec le module (data/glossaire.json).
async function loadGlossary() {
  try {
    const res = await fetch(foundry.utils.getRoute(`modules/${ID}/data/glossaire.json`));
    if (res.ok) setGlossary(await res.json());
    const { termes, formules, expressions } = glossarySize();
    console.log(`${ID} | glossaire : ${termes} termes, ${formules} formules, ${expressions} expressions`);
  } catch (err) {
    console.warn(`${ID} | glossaire illisible`, err);
  }
}

// Traductions en cours : uuid → promesse. Une fiche n'est traduite que par une
// tâche à la fois.
const RUNNING = new Map();

// Renvoie le nombre de documents modifiés.
export async function translateDocument(doc) {
  while (RUNNING.has(doc.uuid)) await RUNNING.get(doc.uuid).catch(() => {});
  const run = translateAndFinish(doc);
  RUNNING.set(doc.uuid, run);
  try {
    return await run;
  } finally {
    RUNNING.delete(doc.uuid);
    saveCache(CACHE);
    doc.render(false); // le badge quitte l'état « en cours »
  }
}

async function translateAndFinish(doc) {
  await OPTS.ready;
  const n = await translateDocumentInner(doc);
  if (n === STALE) return STALE;
  // « complete » distingue une fiche finie d'une fiche interrompue en route.
  const done = { [`flags.${ID}.complete`]: true };
  if (!PENDING.has(doc.uuid)) done[`flags.${ID}.pending`] = false;
  // Rien à traduire dans le contenu (nom propre, fiche vide, texte déjà en
  // français) : la fiche passe quand même sur FR pour traduire l'interface.
  if (n === 0 && stateOf(doc) === "none") {
    done[`flags.${ID}.translated`] = true;
    done[`flags.${ID}.showing`] = "fr";
  }
  await doc.update(done);
  return n;
}

async function translateDocumentInner(doc) {
  if (doc.documentName === "Actor") return translateWithChildren(doc, HTML_FIELDS.Actor, HTML_FIELDS.Item);
  if (doc.documentName === "JournalEntry") return translateWithChildren(doc, null, ["text.content"]);
  const update = await translateFields(doc, HTML_FIELDS[doc.documentName] ?? []);
  if (update === STALE) return STALE;
  if (update) await doc.update(update);
  console.log(`${ID} | « ${doc.name} » : ${update ? "traduit" : "rien à traduire"}`);
  return update ? 1 : 0;
}

// Acteur et ses objets, ou journal et ses pages. Chaque enfant est enregistré
// dès qu'il est traduit : une interruption ne perd que celui en cours, et un
// enfant refusé par Foundry ne bloque pas les autres.
// `fields` : champs du parent, ou null s'il n'est pas traduit lui-même.
async function translateWithChildren(doc, fields, childFields) {
  // Parent déjà traduit (enfants ajoutés ensuite, reprise) : seuls les nouveaux enfants sont traités.
  const update = !fields || doc.getFlag(ID, "translated") ? null : await translateFields(doc, fields);
  if (update === STALE) return STALE;
  if (update) await doc.update(update);

  const children = childrenOf(doc);
  let n = 0;
  let stale = false;
  for (const child of children.docs) {
    if (child.getFlag(ID, "translated")) continue;
    if (child.documentName === "JournalEntryPage" && child.type !== "text") continue;
    const u = await translateFields(child, childFields);
    if (u === STALE) stale = true;
    if (!u || u === STALE) continue;
    try {
      await doc.updateEmbeddedDocuments(children.name, [{ _id: child.id, ...u }]);
      n++;
    } catch (err) {
      console.error(`${ID} | « ${child.name} » (${doc.name}) : traduction non enregistrée`, err);
    }
  }
  if (stale) return STALE; // les enfants restants seront traduits au prochain passage
  if (!update && n) await doc.setFlag(ID, "showing", "fr");
  console.log(`${ID} | « ${doc.name} » : ${n}/${children.docs.length} éléments traduits`);
  return n + (update ? 1 : 0);
}

// --- Bascule traduction / version d'origine -------------------------------

const TYPES = ["Actor", "Item", "JournalEntry"];

function childrenOf(doc) {
  if (doc.documentName === "Actor") return { name: "Item", docs: [...doc.items] };
  if (doc.documentName === "JournalEntry") return { name: "JournalEntryPage", docs: [...doc.pages] };
  return { name: null, docs: [] };
}

// "none" (jamais traduit), "fr" (traduction affichée) ou "en" (original affiché).
export function stateOf(doc) {
  const f = doc.flags?.[ID];
  const translated = f?.translated || childrenOf(doc).docs.some((c) => c.flags?.[ID]?.translated);
  if (!translated) return "none";
  return f?.showing ?? "fr";
}

// Valeurs actuelles des champs listés dans `original` (pour les documents
// traduits par une ancienne version, qui n'avaient pas gardé la traduction).
function capture(doc, original) {
  const out = {};
  for (const key of Object.keys(foundry.utils.flattenObject(original))) {
    foundry.utils.setProperty(out, key, foundry.utils.getProperty(doc, key));
  }
  return out;
}

function swapData(doc, target) {
  const f = doc.flags?.[ID];
  if (!f?.translated || !f.original) return null;
  if (target === "en") {
    const translation = f.translation ?? capture(doc, f.original);
    return { ...f.original, [`flags.${ID}.translation`]: translation, [`flags.${ID}.showing`]: "en" };
  }
  if (!f.translation) return null;
  return { ...f.translation, [`flags.${ID}.showing`]: "fr" };
}

// Bascule entre la traduction et la version d'origine (document + enfants).
export async function toggleDocument(doc) {
  const state = stateOf(doc);
  if (state === "none") return onTranslateClick(doc);
  const target = state === "fr" ? "en" : "fr";

  const children = childrenOf(doc);
  const updates = [];
  for (const child of children.docs) {
    const data = swapData(child, target);
    if (data) updates.push({ _id: child.id, ...data });
  }
  if (updates.length) await doc.updateEmbeddedDocuments(children.name, updates);
  await doc.update(swapData(doc, target) ?? { [`flags.${ID}.showing`]: target });
}

// Repart du texte d'origine et relance la traduction (après une amélioration
// des gabarits ou du modèle). Les marqueurs sont remis à false plutôt que
// supprimés, ce qui suffit à relancer la traduction.
export async function retranslateDocument(doc) {
  if (stateOf(doc) === "fr") await toggleDocument(doc);
  const reset = { [`flags.${ID}.translated`]: false, [`flags.${ID}.showing`]: null, [`flags.${ID}.complete`]: false };
  const children = childrenOf(doc);
  const updates = children.docs.filter((c) => c.flags?.[ID]?.translated).map((c) => ({ _id: c.id, ...reset }));
  if (updates.length) await doc.updateEmbeddedDocuments(children.name, updates);
  await doc.update(reset);
  return onTranslateClick(doc);
}

// Compatibilité : revenir à l'original.
export async function revertDocument(doc) {
  if (stateOf(doc) === "fr") await toggleDocument(doc);
}

// --- Hooks de création ----------------------------------------------------

// Plutonium crée d'abord un document provisoire (« Importing... »), puis le
// renomme et le remplit en plusieurs étapes. On attend que le document ne
// bouge plus pendant QUIET_MS avant de le traduire.
const QUIET_MS = 1500;
const PENDING = new Map(); // uuid → { doc, timer }

// Plutonium est-il au milieu d'un import de ce document ? Il retrouve ses objets
// par leur nom anglais entre deux étapes : on ne touche à rien pendant ce temps.
// - Fenêtre de choix, tâche en cours, Charactermancer : on attend toujours.
// - Liste d'import, assistant d'import… : ils restent souvent ouverts après
//   l'import ; on ne les attend que pour un personnage joueur.
// Plutonium cache certaines fenêtres au lieu de les fermer : elles ne comptent pas.
const PLUTONIUM_STEP = /charactermancer|TempApplication|TaskRunner/i;
const PLUTONIUM_WINDOW = /plut|charactermancer|importer|ImportList/i;
function plutoniumBusy(doc) {
  const apps = [...Object.values(ui.windows ?? {}), ...(foundry.applications?.instances?.values?.() ?? [])];
  return apps.some((app) => {
    if (app?.document) return false; // fiches d'acteur ou d'objet
    const el = app?.element?.[0] ?? app?.element;
    if (!el || el.checkVisibility?.() === false) return false;
    const text = [app.constructor?.name, app.id, app.options?.id, el.id, el.className].filter((v) => typeof v === "string").join(" ");
    if (PLUTONIUM_STEP.test(text)) return true;
    return doc.type === "character" && (PLUTONIUM_WINDOW.test(text) || el.classList?.contains("ve-app"));
  });
}

// Traductions automatiques l'une après l'autre : après un import de vingt
// créatures, chaque fiche est finie avant de passer à la suivante.
let queue = Promise.resolve();

function scheduleTranslate(doc) {
  const entry = PENDING.get(doc.uuid);
  clearTimeout(entry?.timer);
  const timer = setTimeout(() => {
    if (plutoniumBusy(doc)) return scheduleTranslate(doc); // on retentera à la fermeture
    PENDING.delete(doc.uuid);
    queue = queue.then(() => runScheduled(doc));
  }, QUIET_MS);
  PENDING.set(doc.uuid, { doc, timer });
  markPending(doc);
}

async function runScheduled(doc) {
  if (PENDING.has(doc.uuid)) return; // a rebougé entre-temps : un autre passage est prévu
  const collection = doc.parent ? null : doc.collection;
  if (collection && !collection.has(doc.id)) return; // supprimé entre-temps
  try {
    const n = await translateDocument(doc);
    if (n === STALE) scheduleTranslate(doc);
  } catch (err) {
    console.error(`${ID} | échec de traduction pour « ${doc.name} »`, err);
    if (err instanceof ModelError) return; // déjà signalé ; repris au prochain chargement
    ui.notifications.warn(`${t("Notify.Failed")} : ${doc.name}`);
  }
}

// La demande est notée dans le document : si Foundry est rechargé avant la fin,
// la traduction reprend au chargement suivant.
function markPending(doc) {
  if (doc.flags?.[ID]?.pending === game.user.id) return;
  doc.update({ [`flags.${ID}.pending`]: game.user.id }, { render: false }).catch((err) => {
    console.warn(`${ID} | « ${doc.name} » : reprise après rechargement impossible`, err);
  });
}

function resumeInterrupted() {
  if (!setting("enabled")) return;
  const mainGM = game.users.activeGM?.isSelf ?? false;
  const needsResume = (doc) => {
    const f = doc.flags?.[ID];
    if (!f) return false;
    if (f.pending) return f.pending === game.user.id || (mainGM && !game.users.get(f.pending)?.active);
    // Fiches traduites avant la 0.2.25, qui ne notait pas les interruptions :
    // l'acteur est marqué traduit mais il lui reste des objets non traités.
    if (!mainGM || doc.documentName !== "Actor" || !f.translated || f.complete || f.showing === "en") return false;
    if (setting("onlyPlutonium") && !doc.flags.plutonium) return false;
    return [...doc.items].some((i) => !i.flags?.[ID]?.translated);
  };
  const docs = [...game.actors, ...game.items, ...game.journal].filter(needsResume);
  if (docs.length) console.log(`${ID} | ${docs.length} traduction(s) interrompue(s) à reprendre`);
  for (const doc of docs) scheduleTranslate(doc);
}

// Toute modification d'un document en attente (ou de ses enfants) relance l'attente.
function bumpPending(doc) {
  for (let d = doc; d; d = d.parent) {
    if (PENDING.has(d.uuid)) return scheduleTranslate(PENDING.get(d.uuid).doc);
  }
}

function onCreate(doc, _options, userId) {
  if (doc.parent && PENDING.has(doc.parent.uuid)) return bumpPending(doc); // traité avec son parent
  if (!shouldTranslate(doc, userId)) return;
  // Objet ajouté à un acteur (sorts du Charactermancer…) : on traduit l'acteur
  // entier une fois les ajouts terminés, plutôt que chaque objet à part.
  if (doc.parent?.documentName === "Actor") return scheduleTranslate(doc.parent);
  scheduleTranslate(doc);
}

for (const hook of ["updateActor", "updateItem", "deleteItem", "updateJournalEntry", "createJournalEntryPage", "updateJournalEntryPage"]) {
  Hooks.on(hook, (doc) => bumpPending(doc));
}

Hooks.on("createItem", (item, options, userId) => {
  // Un objet ajouté à un acteur existant passe ici ; un objet créé avec
  // son acteur est traité par translateActor.
  onCreate(item, options, userId);
});
Hooks.on("createActor", onCreate);
Hooks.on("createJournalEntry", onCreate);

// --- Bouton « Traduire » sur les fiches -----------------------------------
// Pour les documents déjà présents avant l'installation du module.

async function onTranslateClick(doc) {
  markPending(doc); // une interruption sera reprise au chargement suivant
  try {
    const n = await translateDocument(doc);
    if (n === STALE) return scheduleTranslate(doc);
    if (n) ui.notifications.info(`${t("Notify.Done")} : ${doc.name} (${n})`);
    else ui.notifications.info(`${t("Notify.Nothing")} : ${doc.name}`);
  } catch (err) {
    console.error(`${ID} | échec de traduction pour « ${doc.name} »`, err);
    ui.notifications.error(`${t("Notify.Failed")} : ${doc.name}`);
  }
}

Hooks.on("getHeaderControlsApplicationV2", (app, controls) => {
  const doc = app.document;
  if (!game.user.isGM || !doc || !["Actor", "Item", "JournalEntry"].includes(doc.documentName)) return;
  if (controls.some((c) => c.action === "truchementTranslate")) return;
  // Appelé avec this = application (actions) ou sans contexte (onClick).
  const handler = function () { return onTranslateClick(this?.document ?? doc); };
  // Les deux branchements : selon la version, Foundry passe par onClick
  // ou par la table des actions de l'application.
  app.options.actions ??= {};
  app.options.actions.truchementTranslate = handler;
  controls.push({
    icon: "fa-solid fa-language",
    label: "TRUCHEMENT.Controls.Translate",
    action: "truchementTranslate",
    onClick: handler,
  });
});

// --- Badge d'état dans l'en-tête des fiches -------------------------------
// Affiche l'état de Truchement ; un clic (MJ) bascule entre la traduction
// et la version d'origine, ou lance la traduction si rien n'est traduit.

const BADGE = {
  none: { icon: "fa-solid fa-language", label: "", tip: "Badge.None" },
  fr: { icon: "fa-solid fa-language", label: "FR", tip: "Badge.Fr" },
  en: { icon: "fa-solid fa-language", label: "EN", tip: "Badge.En" },
};

Hooks.on("renderApplicationV2", (app, element) => {
  const doc = app.document;
  if (!doc || !TYPES.includes(doc.documentName)) return;
  const header = element?.querySelector?.(".window-header");
  if (!header) return;
  header.querySelector(".truchement-badge")?.remove();

  const state = stateOf(doc);
  const running = RUNNING.has(doc.uuid);
  if (state === "none" && !game.user.isGM) return;
  const b = BADGE[state];

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `truchement-badge header-control state-${state}`;
  const tip = t(running ? "Badge.Busy" : b.tip);
  btn.dataset.tooltip = tip;
  btn.setAttribute("aria-label", tip);
  btn.classList.toggle("busy", running);
  btn.innerHTML = `<i class="${b.icon}"></i>${b.label ? `<span>${b.label}</span>` : ""}`;
  btn.disabled = !game.user.isGM || running;

  // Empêche le déplacement de la fenêtre quand on clique sur le badge.
  btn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  btn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    btn.disabled = true;
    btn.classList.add("busy");
    try {
      // Maj+clic : retraduire depuis l'original.
      if (ev.shiftKey && state !== "none") await retranslateDocument(doc);
      else await toggleDocument(doc);
    } catch (err) {
      console.error(`${ID} | échec de la bascule pour « ${doc.name} »`, err);
      ui.notifications.error(`${t("Notify.Failed")} : ${doc.name}`);
    } finally {
      btn.disabled = false;
      btn.classList.remove("busy");
    }
  });

  const anchor = header.querySelector('[data-action="toggleControls"]') ?? header.querySelector('[data-action="close"]');
  if (anchor) anchor.before(btn);
  else header.append(btn);

  // Bouton « Signaler un problème de traduction » (MJ).
  header.querySelector(".truchement-report")?.remove();
  if (game.user.isGM && state !== "none") {
    const flag = document.createElement("button");
    flag.type = "button";
    flag.className = "truchement-report header-control";
    flag.dataset.tooltip = t("Report.Button");
    flag.setAttribute("aria-label", t("Report.Button"));
    flag.innerHTML = '<i class="fa-solid fa-flag"></i>';
    flag.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    flag.addEventListener("click", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      flag.disabled = true;
      try {
        await reportDocument(app, doc, setting("reportUrl"), { stateOf, toggleDocument });
      } finally {
        flag.disabled = false;
      }
    });
    btn.after(flag);
  }

  // Badge sur FR : toute la fiche passe en français, interface comprise.
  if (state === "fr" && setting("translateInterface")) {
    watchInterface(app, element, OPTS, () => saveCache(CACHE));
  } else {
    unwatchInterface(app, element);
  }
});

Hooks.on("closeApplicationV2", (app) => unwatchInterface(app));

// --- Correction d'un libellé (Alt+clic, MJ) ---------------------------------

async function correctLabel(label) {
  const { DialogV2 } = foundry.applications.api;
  const esc = (v) => foundry.utils.escapeHTML(v);
  const fr = await DialogV2.prompt({
    window: { title: t("Correct.Title") },
    content: `<p>${t("Correct.Original")} : <strong>${esc(label.en)}</strong></p>
      <input type="text" name="fr" value="${esc(label.fr)}" autofocus>`,
    ok: { label: t("Correct.Save"), callback: (_event, button) => button.form.elements.fr.value.trim() },
    rejectClose: false,
  });
  if (!fr) return;
  const all = { ...(setting("corrections") ?? {}), [label.en]: fr };
  await game.settings.set(ID, "corrections", all);
  applyCorrection(label.en, fr);
  // On remet l'anglais : le suivi de la fiche le retraduit aussitôt avec la
  // correction, et le retour en EN reste possible.
  if (label.node.isConnected) label.node.nodeValue = label.node.nodeValue.replace(label.fr, label.en);
}

document.addEventListener(
  "click",
  (ev) => {
    if (!ev.altKey || !game.user?.isGM) return;
    const label = translatedLabelAt(ev.target);
    if (!label) return;
    ev.preventDefault();
    ev.stopPropagation();
    correctLabel(label);
  },
  true,
);

// Banc d'essai du déroulement dans Foundry : node test/foundry.mjs
//
// main.js tourne ici avec un Foundry minimal et un faux worker de traduction.
// On vérifie ce qui se passe quand la traduction d'un acteur est interrompue
// (rechargement, panne du modèle) et quand Plutonium a des fenêtres ouvertes.

import { readFileSync } from "node:fs";
import { CACHE } from "../src/engine/pipeline.js";

const get = (o, p) => p.split(".").reduce((v, k) => v?.[k], o);
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
function merge(target, data) {
  for (const [path, v] of Object.entries(data)) {
    const keys = path.split(".");
    let o = target;
    for (const k of keys.slice(0, -1)) o = o[k] ??= {};
    const last = keys.at(-1);
    if (isObj(v)) merge((o[last] = isObj(o[last]) ? o[last] : {}), v);
    else o[last] = v;
  }
}

// --- Foundry minimal --------------------------------------------------------

const hooks = {};
globalThis.Hooks = {
  on: (n, fn) => (hooks[n] ??= []).push(fn),
  once: (n, fn) => (hooks[n] ??= []).push(fn),
};
const call = (n, ...a) => (hooks[n] ?? []).forEach((fn) => fn(...a));

let refused = null; // nom (anglais) d'un objet dont l'enregistrement échoue
class Doc {
  constructor(documentName, data, parent = null) {
    Object.assign(this, { flags: {}, system: {} }, structuredClone(data), { documentName, parent });
    this.id = this._id = data.name;
    this.uuid = `${parent ? `${parent.uuid}.` : ""}${documentName}.${this.id}`;
  }
  getFlag(scope, key) { return this.flags[scope]?.[key]; }
  async setFlag(scope, key, v) { return this.update({ [`flags.${scope}.${key}`]: v }); }
  render() {}
  async update(data) {
    await null;
    if (refused === this.id) throw new Error("validation refusée");
    merge(this, data);
    call(`update${this.documentName}`, this, data, {}, "gm");
  }
  async updateEmbeddedDocuments(_name, updates) {
    if (updates.some((u) => u._id === refused)) throw new Error("validation refusée");
    for (const { _id, ...u } of updates) await this.items.get(_id).update(u);
  }
}
class Items extends Map { [Symbol.iterator]() { return this.values(); } }

const PLUT = { plutonium: { page: "bestiary.html" } };
const desc = (value) => ({ description: { value } });
function hag(name = "Mad Maggie", flags = {}) {
  CACHE.clear();
  const a = new Doc("Actor", { name, type: "npc", flags: { ...PLUT, ...flags } });
  a.items = new Items();
  for (const [n, d] of [
    ["Magic Resistance", "<p>The hag has advantage on saving throws against spells.</p>"],
    ["Night Hag Items", "<p>A night hag carries two very rare magic items that she must craft for herself.</p>"],
    ["Claws (Hag Form Only)", "<p>The hag slashes at one target with her claws.</p>"],
    ["Change Shape", "<p>The hag magically polymorphs into a humanoid.</p>"],
  ]) a.items.set(n, new Doc("Item", { name: n, flags: PLUT, system: desc(d) }, a));
  return a;
}

const settings = { enabled: true, onlyPlutonium: true, translateInterface: false, corrections: {} };
const user = { id: "gm", isGM: true, active: true, isSelf: true };
globalThis.game = {
  user,
  users: Object.assign(new Map([["gm", user]]), { activeGM: user }),
  i18n: { localize: (k) => k },
  settings: { register() {}, get: (_id, k) => settings[k] },
  modules: new Map([["truchement", {}]]),
  packs: new Map(),
  actors: [], items: [], journal: [],
};
const notes = [];
globalThis.ui = { windows: {}, notifications: { info: (m) => notes.push(m), warn: (m) => notes.push(m), error: (m) => notes.push(m) } };
globalThis.foundry = {
  utils: { getProperty: get, setProperty: (o, p, v) => merge(o, { [p]: v }), getRoute: (p) => p, flattenObject: (o) => o },
  applications: { instances: new Map() },
};
globalThis.document = { body: { classList: { toggle() {} } }, addEventListener() {}, getElementById: () => null };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.fetch = async (p) => ({ ok: true, json: async () => JSON.parse(readFileSync(new URL(`../${p.replace("modules/truchement/", "")}`, import.meta.url))) });

// Faux worker. mode : "ok", "muet" (ne répond pas : rechargement pendant la
// traduction) ou "panne" (le script du worker ne se charge pas).
let mode = "ok";
let answers = Infinity; // nombre de réponses avant de se taire
let current = null;
globalThis.Worker = class {
  constructor() {
    current = this;
    this.dead = mode === "panne";
    if (this.dead) setTimeout(() => this.onerror({ message: "CDN injoignable" }), 1);
  }
  terminate() { this.dead = true; }
  postMessage({ id, texts }) {
    if (this.dead || mode === "muet" || answers-- <= 0) return;
    setTimeout(() => this.onmessage({ data: { type: "result", id, texts: texts.map((t) => `FR ${t}`) } }), 1);
  }
};

const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, Math.min(ms, 15), ...a); // 1,5 s → 15 ms
const wait = (ms = 250) => new Promise((r) => realTimeout(r, ms));
console.log = () => {};
console.error = () => {};
console.warn = () => {};

const load = async (tag) => {
  for (const k of Object.keys(hooks)) delete hooks[k];
  await import(`../src/main.js?${tag}`);
  call("ready");
  await wait();
};

let failed = 0;
const check = (cond, msg) => {
  process.stdout.write(`${cond ? "ok   " : "ÉCHEC"} ${msg}\n`);
  if (!cond) (failed++, (process.exitCode = 1));
};
const names = (a) => [a.name, ...[...a.items].map((i) => i.name)].join(" | ");
const allFrench = (a) => [...a.items].every((i) => i.flags.truchement?.translated && i.system.description.value.includes("FR "));
const create = (a) => (game.actors.push(a), call("createActor", a, {}, "gm"));

// --- Scénarios ----------------------------------------------------------------

await load("a");
const a1 = hag();
create(a1);
await wait();
check(a1.name === "FR Mad Maggie" && allFrench(a1), `import normal : ${names(a1)}`);

// Rechargement pendant la traduction : l'acteur est fait, pas tous les objets.
answers = 3;
const a2 = hag("Bitter Breath");
create(a2);
await wait();
check(a2.name.startsWith("FR") && !allFrench(a2), `interrompu : ${names(a2)}`);
answers = Infinity;
await load("b");
check(allFrench(a2), `repris au chargement suivant : ${names(a2)}`);

// Fiche laissée à moitié traduite par la 0.2.24.
const a3 = hag("Maggie folle", { truchement: { translated: true, showing: "fr", original: { name: "Mad Maggie" }, translation: { name: "Maggie folle" } } });
const a4 = hag("Kallias EN", { truchement: { translated: true, showing: "en", original: { name: "Kallias EN" }, translation: { name: "Kallias" } } });
game.actors.push(a3, a4);
await load("c");
check(allFrench(a3) && a3.name === "Maggie folle", `ancienne fiche partielle complétée : ${names(a3)}`);
check(!allFrench(a4), "une fiche laissée en EN n'est pas touchée");

// Panne du modèle : rien d'écrit à moitié, puis reprise.
await load("d");
mode = "panne";
current.dead = true;
current.onerror({ message: "worker arrêté" });
const [a5, a6] = [hag("Chukka"), hag("Clonk")];
create(a5);
create(a6);
await wait();
check(a5.name === "Chukka" && a6.items.get("Claws (Hag Form Only)").name === "Claws (Hag Form Only)", "modèle en panne : la fiche reste entière en anglais");
mode = "ok";
await load("e");
check(allFrench(a5) && allFrench(a6), "modèle revenu : les deux fiches sont traduites");

// Un objet refusé par Foundry ne bloque pas les autres.
refused = "Night Hag Items";
const a7 = hag("Elliach");
create(a7);
await wait();
check([...a7.items].filter((i) => i.flags.truchement?.translated).length === 3, `objet refusé : ${names(a7)}`);
refused = null;

// Fenêtres de Plutonium.
const win = (cls, visible = true) => new (({ [cls]: class { element = { className: "ve-app", checkVisibility: () => visible }; } })[cls])();
const importWith = async (app, name, type = "npc") => {
  foundry.applications.instances.set("w", app);
  const a = hag(name);
  a.type = type;
  create(a);
  await wait();
  const during = allFrench(a);
  foundry.applications.instances.clear();
  await wait();
  return [during, allFrench(a)].join();
};
check((await importWith(win("ChooseImporter"), "W1")) === "true,true", "assistant d'import resté ouvert : le PNJ est traduit quand même");
check((await importWith(win("TempApplication"), "W2")) === "false,true", "fenêtre de choix ouverte : traduit à la fermeture");
check((await importWith(win("TempApplication", false), "W3")) === "true,true", "fenêtre cachée : ignorée");
check((await importWith(win("ImportListClass"), "W4", "character")) === "false,true", "personnage joueur : on attend la fermeture de toute fenêtre Plutonium");

process.stdout.write(failed ? `${failed} ÉCHEC(S)\n` : "Déroulement : toutes les vérifications passent.\n");
process.exit();

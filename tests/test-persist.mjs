import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8")
    .replace("const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 150;")
    .replace("const SYNO_LOGIN_RETRY_TIMEOUT_MS = 30000;", "const SYNO_LOGIN_RETRY_TIMEOUT_MS = 300;")
    .replace("const SYNO_CREATE_TIMEOUT_MS = 120000;", "const SYNO_CREATE_TIMEOUT_MS = 400;");
const background = readFileSync(`${root}/background.js`, "utf8");

const keepAlive = setInterval(() => {}, 1000);
const store = {};
const badge = { text: "", bg: null, fg: null };
const state = { settings: null, fetchImpl: null, banners: [] };
const ctx = {
    console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Map, Set, Date, Math, JSON, String, Boolean, Array, Number,
    fetch: (...a) => state.fetchImpl(...a),
    browser: {
        storage: { local: {
            get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : (state.settings && k in state.settings ? state.settings[k] : d[k]); return o; },
            set: async (o) => { Object.assign(store, o); } }, onChanged: { addListener() {} } },
        contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
        runtime: { onMessage: { addListener(fn) { ctx.__onMessage = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.4.0" }) },
        permissions: { contains: async () => true },
        notifications: { create: async () => {} },
        scripting: { executeScript: async ({ args }) => { state.banners.push({ id: args[0], state: args[1], autoClose: args[4] }); return [{}]; } },
        action: {
            setBadgeText: async ({ text }) => { badge.text = text; },
            setBadgeBackgroundColor: async ({ color }) => { badge.bg = color; },
            setBadgeTextColor: async ({ color }) => { badge.fg = color; },
        },
    },
};
vm.createContext(ctx);
vm.runInContext(syno, ctx);
vm.runInContext(background, ctx);
await new Promise((r) => setTimeout(r, 20));

const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", deviceId: "", destinations: [], feedback: "banner", notify: true };
const okJson = (d = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data: d }) });
const bloque = (url, init) => new Promise((_, rej) => {
    if (init.signal.aborted) { rej(init.signal.reason); return; }
    init.signal.addEventListener("abort", () => rej(init.signal.reason));
});
const bannerIdCourant = () => state.banners[0].id;
const reset = () => { state.settings = { ...base }; state.banners = []; ctx.synoDropSession(); store.log = []; store.pending = []; badge.text = ""; };

// 1. La carte d'échec ne se referme jamais seule ; celle de succès, si.
reset();
state.fetchImpl = async (u, i) => i.body.toString().includes("SYNO.API.Auth") ? okJson({ sid: "S" }) : okJson();
await ctx.sendUrls(["http://x/ok"], "video", 42);
const succes = state.banners[state.banners.length - 1];
assert.equal(succes.state, "ok");
assert.ok(succes.autoClose > 0, "un succès se referme seul");
reset();
state.fetchImpl = bloque;
await ctx.sendUrls(["http://x/ko"], "video", 42);
const echec = state.banners[state.banners.length - 1];
assert.equal(echec.state, "error");
assert.equal(echec.autoClose, 0, "un échec reste jusqu'à ce qu'on le ferme");
console.log("1. bannière : succès éphémère, échec persistant");

// 2. La pastille compte les échecs.
assert.equal(badge.text, "1");
assert.equal(badge.bg, "#b42318");
assert.equal(store.pending.length, 1, "l'échec entre dans la liste à retenter");
reset();
let n = 0;
state.fetchImpl = async (u, i) => {
    if (i.body.toString().includes("SYNO.API.Auth")) return okJson({ sid: "S" });
    return ++n <= 2 ? { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) } : okJson();
};
await ctx.sendUrls(["http://x/1", "http://x/2", "http://x/3"], "absent", 42);
assert.equal(badge.text, "2", `deux échecs attendus, pastille « ${badge.text} »`);
console.log(`2. pastille : ${badge.text} échecs sur 3 envois, fond ${badge.bg}`);

// 3. Elle s'accumule entre deux envois.
state.fetchImpl = bloque;
ctx.synoDropSession();
await ctx.sendUrls(["http://x/4"], "", 42);
assert.equal(badge.text, "3", "les échecs s'ajoutent");
console.log("3. pastille cumulative entre les envois");

// 4. Elle survit au déchargement de la page d'événements.
badge.text = "";
await ctx.synoBadgeSync();
assert.equal(badge.text, "3", "la pastille se repeint depuis le stockage");
console.log("4. pastille repeinte au réveil du script de fond");

// 5. Une annulation volontaire ne compte pas comme un échec.
reset();
state.fetchImpl = bloque;
const enCours = ctx.sendUrls(["http://x/a", "http://x/b"], "", 42);
await new Promise((r) => setTimeout(r, 20));
await ctx.__onMessage({ type: "cancel", id: bannerIdCourant() });
const res5 = await enCours;
assert.ok(res5.every((x) => !x.ok), "les deux liens ressortent en échec");
assert.equal(badge.text, "", `une annulation ne doit rien compter, pastille « ${badge.text} »`);
assert.equal((store.pending || []).length, 0, "une annulation ne laisse rien à retenter");
console.log("5. annulation volontaire : rien à retenter, pastille éteinte");

// 6. Vider la liste éteint la pastille.
await ctx.synoPendingClear();
await ctx.synoBadgeSync();
assert.equal(badge.text, "");
assert.equal(store.pending.length, 0);
console.log("6. liste vidée : pastille éteinte");

clearInterval(keepAlive);
console.log("\nTous les tests de persistance passent.");

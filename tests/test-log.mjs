import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8").replace(
    "const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 200;")
    .replace("loginTimeout: 180,", "loginTimeout: 0.6,")
    .replace("const SYNO_WAIT_MIN_S = 30;", "const SYNO_WAIT_MIN_S = 0;");
const background = readFileSync(`${root}/background.js`, "utf8");

const keepAlive = setInterval(() => {}, 1000);
const store = {};
const state = { settings: null, fetchImpl: null, banners: [] };
const ctx = {
    console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Map, Set, Date, Math, JSON, Array, String, Boolean, Number,
    fetch: (...a) => state.fetchImpl(...a),
    browser: {
        storage: {
            local: {
                get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : (state.settings && k in state.settings ? state.settings[k] : d[k]); return o; },
                set: async (o) => { Object.assign(store, o); },
            },
            onChanged: { addListener() {} },
        },
        contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
        runtime: { onMessage: { addListener(fn) { ctx.__onMessage = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.4.0" }) },
        permissions: { contains: async () => true },
        notifications: { create: async () => {} },
        scripting: { executeScript: async ({ args }) => { state.banners.push(args[1]); return [{}]; } },
    },
};
vm.createContext(ctx);
vm.runInContext(syno, ctx);
vm.runInContext(background, ctx);
await new Promise((r) => setTimeout(r, 10));

const MDP = "MotDePasseTresSecret123";
state.settings = { protocol: "https", host: "nas.local", port: 5001, username: "dsmuser", password: MDP, deviceId: "", destinations: [], feedback: "banner", notify: true };
const okJson = (data = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const dsmErr = (code) => ({ ok: true, status: 200, json: async () => ({ success: false, error: { code } }) });

// 1. Un succès et un échec DSM : deux entrées, code conservé.
state.fetchImpl = async (url, init) => {
    const body = init.body.toString();
    if (body.includes("SYNO.API.Auth")) return okJson({ sid: "S1" });
    return body.includes("x%2F2") ? dsmErr(401) : okJson();
};
await ctx.sendUrls(["http://x/1", "http://x/2"], "video/Films", 42);
let log = await ctx.synoLogRead();
assert.equal(log.length, 2);
assert.equal(log[0].url, "http://x/2");          // le plus récent d'abord
assert.equal(log[0].ok, false);
assert.equal(log[0].code, 401);
assert.match(log[0].message, /Nombre maximum de tâches/);
assert.equal(log[1].ok, true);
assert.equal(log[1].code, null);
assert.equal(log[1].destination, "video/Films");
assert.ok(log.every((e) => typeof e.ms === "number" && e.ms >= 0));
console.log("1. succès et échec journalisés, code DSM conservé, ordre antichronologique");

// 2. Session reprise (107) : la colonne des reconnexions le montre.
await ctx.synoLogClear();
let creates = 0;
state.fetchImpl = async (url, init) => {
    const body = init.body.toString();
    if (body.includes("SYNO.API.Auth")) return okJson({ sid: `S${++creates}` });
    return (creates === 1 && ++creates) ? dsmErr(107) : okJson();
};
ctx.synoDropSession();
await ctx.sendUrls(["http://x/3"], "", 42);
log = await ctx.synoLogRead();
assert.equal(log.length, 1);
assert.ok(log[0].logins >= 1, `reconnexion attendue, vu ${log[0].logins}`);
console.log(`2. session reprise : ${log[0].logins} reconnexion(s) notée(s) pour cet envoi`);

// 3. Délai dépassé : code null, message explicite, durée mesurée.
await ctx.synoLogClear();
ctx.synoDropSession();
state.fetchImpl = (url, init) => new Promise((_, rej) => {
    if (init.signal.aborted) { rej(init.signal.reason); return; }
    init.signal.addEventListener("abort", () => rej(init.signal.reason));
});
await ctx.sendUrls(["http://x/4"], "", 42);
log = await ctx.synoLogRead();
assert.equal(log[0].code, null);
assert.match(log[0].message, /pas ouvert de session/);
assert.ok(log[0].loginMs >= 580, `attente journalisée : ${log[0].loginMs} ms`);
assert.match(ctx.synoLogAsText(log, { protocol: "https", host: "nas.local", port: 5001 }), /attente:\d{3} ms/);
assert.ok(log[0].ms >= 580, `attente de connexion attendue ~600 ms, vue ${log[0].ms}`);
console.log(`3. délai dépassé journalisé, durée ${log[0].ms} ms`);

// 4. Rotation : le journal ne dépasse pas SYNO_LOG_MAX.
await ctx.synoLogClear();
for (let i = 0; i < 320; i++) await ctx.synoLogAdd({ url: `http://x/${i}`, ok: true, ms: 1 });
log = await ctx.synoLogRead();
assert.equal(log.length, 300);
assert.equal(log[0].url, "http://x/319", "le plus récent est gardé");
assert.equal(log[299].url, "http://x/20", "les plus anciens tombent");
console.log("4. rotation à 300 entrées, les plus anciennes tombent");

// 5. Lien très long tronqué.
await ctx.synoLogClear();
await ctx.synoLogAdd({ url: "magnet:?xt=urn:btih:" + "a".repeat(500), ok: false, message: "x" });
log = await ctx.synoLogRead();
assert.equal(log[0].url.length, 180);
console.log("5. lien long tronqué à 180 caractères");

// 6. AUCUN secret dans le journal.
await ctx.synoLogClear();
state.fetchImpl = async (url, init) => init.body.toString().includes("SYNO.API.Auth") ? dsmErr(400) : okJson();
ctx.synoDropSession();
await ctx.sendUrls(["http://x/5"], "", 42);
const texte = JSON.stringify(await ctx.synoLogRead());
assert.ok(!texte.includes(MDP), "le mot de passe ne doit jamais entrer dans le journal");
assert.ok(!texte.includes("dsmuser"), "le compte ne doit pas entrer dans le journal");
console.log("6. ni mot de passe ni compte dans le journal");

// 7. Export texte lisible, sans secret.
const sortie = ctx.synoLogAsText(await ctx.synoLogRead(), state.settings);
assert.ok(!sortie.includes(MDP) && !sortie.includes("dsmuser"));
assert.match(sortie, /SynoDL 1\.4\.0 — journal/);
assert.match(sortie, /nas\.local:5001/);
console.log("7. export texte propre");
console.log("\n--- aperçu de l'export ---");
console.log(sortie.split("\n").slice(0, 7).join("\n"));

clearInterval(keepAlive);
console.log("\nTous les tests du journal passent.");

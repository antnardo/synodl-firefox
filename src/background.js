"use strict";

/**
 * background.js — Menu contextuel, envois, retour visuel.
 *
 * Le menu est reconstruit à chaque changement de réglages. L'identifiant
 * d'une entrée encode sa destination : `synodl|video/Films`, la partie
 * vide signifiant « destination par défaut de Download Station ».
 */

const MENU_ROOT = "synodl";
const MENU_CONTEXTS = ["link", "selection", "image", "video", "audio"];

/** Schémas acceptés par Download Station, pour l'extraction depuis une sélection. */
const URL_PATTERN =
    /\b((?:https?|ftps?|magnet|ed2k|thunder|flashget|qqdl):[^\s"'<>]+)/i;

const BANNER_MS_OK = 3500;

/**
 * Zéro : une bannière d'échec ne se referme jamais seule. Neuf secondes
 * suffisaient à la manquer, et un envoi qu'on croit parti alors qu'il a
 * échoué est exactement ce que ce retour visuel doit empêcher. La croix et
 * le clic la ferment.
 */
const BANNER_MS_ERROR = 0;

let bannerSeq = 0;

/**
 * Envois en cours, par identifiant de bannière. La croix de la bannière
 * envoie un message `cancel` portant cet identifiant ; le contrôleur
 * correspondant interrompt alors la requête en vol.
 */
const pendingSends = new Map();

/**
 * Identifiants annulés depuis la bannière. Un envoi peut aussi s'interrompre
 * de lui-même quand le NAS est injoignable, et il faut alors le dire : seule
 * une annulation demandée par l'utilisateur reste silencieuse.
 */
const cancelled = new Set();

/* ------------------------------------------------------------------ */
/* Menu contextuel                                                    */
/* ------------------------------------------------------------------ */

async function buildMenus() {
    await browser.contextMenus.removeAll();
    const settings = await synoLoadSettings();
    const destinations = settings.destinations.filter(Boolean);

    if (destinations.length === 0) {
        browser.contextMenus.create({
            id: `${MENU_ROOT}|`,
            title: "Envoyer à la Download Station",
            contexts: MENU_CONTEXTS,
        });
        return;
    }

    if (destinations.length === 1) {
        browser.contextMenus.create({
            id: `${MENU_ROOT}|${destinations[0]}`,
            title: `Envoyer à la Download Station (${destinations[0]})`,
            contexts: MENU_CONTEXTS,
        });
        return;
    }

    browser.contextMenus.create({
        id: MENU_ROOT,
        title: "Envoyer à la Download Station",
        contexts: MENU_CONTEXTS,
    });
    for (const destination of destinations) {
        browser.contextMenus.create({
            id: `${MENU_ROOT}|${destination}`,
            parentId: MENU_ROOT,
            title: destination,
            contexts: MENU_CONTEXTS,
        });
    }
    browser.contextMenus.create({
        id: `${MENU_ROOT}|`,
        parentId: MENU_ROOT,
        title: "Dossier par défaut du NAS",
        contexts: MENU_CONTEXTS,
    });
}

function pickUrl(info) {
    if (info.linkUrl) {
        return info.linkUrl;
    }
    if (info.srcUrl) {
        return info.srcUrl;
    }
    if (info.selectionText) {
        const match = info.selectionText.match(URL_PATTERN);
        if (match) {
            return match[1];
        }
    }
    return "";
}

/* ------------------------------------------------------------------ */
/* Bannière injectée dans la page                                     */
/* ------------------------------------------------------------------ */

/**
 * Exécutée dans le contexte de l'onglet, pas ici : cette fonction est
 * sérialisée par `scripting.executeScript` et ne doit donc rien référencer
 * de la portée de ce fichier.
 *
 * Elle est idempotente — rappelée avec le même `id`, elle met à jour la
 * carte existante au lieu d'en empiler une seconde.
 *
 * Un clic sur la carte la ferme. Sa croix fait de même, et interrompt en
 * plus l'envoi s'il est encore en cours, par un message au script
 * d'arrière-plan : `browser` est ici le global du bac à sable des scripts
 * de contenu, pas celui de ce fichier.
 */
function synodlBanner(id, state, title, message, autoCloseMs) {
    const HOST_ID = "synodl-banner-host";
    let host = document.getElementById(HOST_ID);

    if (!host) {
        host = document.createElement("div");
        host.id = HOST_ID;
        // En ligne et !important : la feuille de style de la page ne doit pas
        // pouvoir déplacer ni masquer la bannière. Une règle de page ciblant
        // l'identifiant suffirait autrement à la neutraliser — d'où les
        // propriétés d'affichage reprises une à une.
        host.style.cssText = [
            "display:block",
            "visibility:visible",
            "opacity:1",
            "position:fixed",
            "top:12px",
            "right:12px",
            "bottom:auto",
            "left:auto",
            "z-index:2147483647",
            "margin:0",
            "padding:0",
            "border:0",
            "width:auto",
            "height:auto",
            "min-width:0",
            "min-height:0",
            "max-width:none",
            "max-height:none",
            "transform:none",
            "filter:none",
            "clip-path:none",
            "background:none",
            "pointer-events:none",
        ]
            .map((rule) => `${rule} !important`)
            .join(";");
        host.attachShadow({ mode: "open" });

        const style = document.createElement("style");
        style.textContent = `
.stack {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    direction: ltr;
    text-align: left;
}
.card {
    pointer-events: auto;
    cursor: pointer;
    box-sizing: border-box;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    max-width: 340px;
    padding: 11px 14px;
    border: 1px solid rgba(0, 0, 0, 0.08);
    border-radius: 10px;
    background: #ffffff;
    color: #1c1c1e;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18);
    font: 400 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    opacity: 0;
    transform: translateX(12px);
    transition: opacity 0.2s ease, transform 0.2s ease;
}
.card.in { opacity: 1; transform: none; }
.text { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; }
.title { font-weight: 600; }
.msg { opacity: 0.75; overflow-wrap: anywhere; }
.mark {
    flex: 0 0 auto;
    box-sizing: border-box;
    width: 14px;
    height: 14px;
    margin-top: 2px;
    border-radius: 50%;
}
.pending .mark {
    border: 2px solid rgba(0, 0, 0, 0.15);
    border-top-color: #1c6ea4;
    animation: synodl-spin 0.7s linear infinite;
}
.ok .mark { background: #1a7f37; }
.error .mark { background: #b42318; }
.close {
    flex: 0 0 auto;
    box-sizing: border-box;
    width: 20px;
    height: 20px;
    margin: -2px -6px 0 0;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: inherit;
    opacity: 0.55;
    font: 400 18px/20px system-ui, -apple-system, "Segoe UI", sans-serif;
    cursor: pointer;
}
.close:hover { opacity: 1; background: rgba(0, 0, 0, 0.07); }
@keyframes synodl-spin { to { transform: rotate(360deg); } }
@media (prefers-color-scheme: dark) {
    .card {
        background: #2b2a33;
        color: #fbfbfe;
        border-color: rgba(255, 255, 255, 0.12);
    }
    .pending .mark {
        border-color: rgba(255, 255, 255, 0.2);
        border-top-color: #5aa6dc;
    }
    .ok .mark { background: #4ac26b; }
    .error .mark { background: #ff6b62; }
    .close:hover { background: rgba(255, 255, 255, 0.12); }
}`;

        const stack = document.createElement("div");
        stack.className = "stack";
        host.shadowRoot.append(style, stack);
        (document.body || document.documentElement).appendChild(host);
    }

    const stack = host.shadowRoot.querySelector(".stack");
    let card = stack.querySelector(`[data-id="${id}"]`);

    const dismiss = () => {
        card.remove();
        if (!stack.children.length) {
            host.remove();
        }
    };

    if (!card) {
        card = document.createElement("div");
        card.dataset.id = id;
        card.setAttribute("role", "status");
        card.innerHTML =
            '<span class="mark"></span>' +
            '<span class="text"><span class="title"></span>' +
            '<span class="msg"></span></span>' +
            '<button class="close" type="button">&times;</button>';
        card.addEventListener("click", dismiss);
        // Le clic sur la croix remonte ensuite jusqu'à la carte, qui se ferme.
        card.querySelector(".close").addEventListener("click", () => {
            if (card.classList.contains("pending")) {
                browser.runtime
                    .sendMessage({ type: "cancel", id })
                    .catch(() => {});
            }
        });
        stack.appendChild(card);
        requestAnimationFrame(() => card.classList.add("in"));
    }

    card.className = `card ${state}${card.classList.contains("in") ? " in" : ""}`;
    card.querySelector(".title").textContent = title;
    card.querySelector(".msg").textContent = message || "";
    const close = card.querySelector(".close");
    close.title = state === "pending" ? "Annuler l'envoi" : "Fermer";
    close.setAttribute("aria-label", close.title);

    clearTimeout(card.synodlTimer);
    if (autoCloseMs > 0) {
        card.synodlTimer = setTimeout(() => {
            card.classList.remove("in");
            setTimeout(dismiss, 220);
        }, autoCloseMs);
    }
}

/** Retourne false si l'onglet n'accepte pas d'injection (page privilégiée…). */
async function showBanner(tabId, id, state, title, message, autoCloseMs) {
    if (typeof tabId !== "number") {
        return false;
    }
    try {
        await browser.scripting.executeScript({
            target: { tabId },
            func: synodlBanner,
            args: [id, state, title, message || "", autoCloseMs],
        });
        return true;
    } catch (err) {
        return false;
    }
}

function notify(title, message) {
    return browser.notifications.create({
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/icon-96.png"),
        title,
        message,
    });
}

/** Bannière si possible et souhaitée, notification système sinon. */
async function announce(tabId, id, state, title, message, useBanner) {
    const autoClose = state === "error" ? BANNER_MS_ERROR : BANNER_MS_OK;
    if (useBanner) {
        const shown = await showBanner(
            tabId,
            id,
            state,
            title,
            message,
            autoClose
        );
        if (shown) {
            return;
        }
    }
    await notify(title, message);
}

/* ------------------------------------------------------------------ */
/* Envoi                                                              */
/* ------------------------------------------------------------------ */

/**
 * Envoie une liste d'URL et retourne un résultat par URL.
 * Les erreurs ne sont jamais propagées : elles sont rapportées par entrée.
 */
async function sendUrls(urls, destination, tabId = null) {
    const settings = await synoLoadSettings();
    const id = ++bannerSeq;

    // Les erreurs restent visibles même si le retour visuel est désactivé ;
    // seul le choix « notification système » les y renvoie.
    const errorBanner = settings.feedback !== "notification";
    const okBanner = settings.feedback === "banner";

    const fail = async (message) => {
        await announce(tabId, id, "error", "SynoDL", message, errorBanner);
        try {
            for (const url of urls) {
                await synoLogAdd({ url, destination, ok: false, message });
                await synoPendingAdd({ url, destination, message });
            }
            await synoBadgeSync();
        } catch (ignore) {
            // La trace est secondaire : le refus, lui, a été annoncé.
        }
        return urls.map((url) => ({ url, ok: false, message }));
    };

    if (!settings.host || !settings.username) {
        browser.runtime.openOptionsPage();
        return fail("Renseignez d'abord le NAS dans les réglages de SynoDL.");
    }

    const origins = [synoOriginPattern(settings)];
    if (!(await browser.permissions.contains({ origins }))) {
        browser.runtime.openOptionsPage();
        return fail(
            "Firefox n'a pas encore l'autorisation de contacter ce NAS. " +
                "Ouvrez les réglages de SynoDL et enregistrez-les."
        );
    }

    const target = destination || "dossier par défaut";
    if (okBanner) {
        await showBanner(
            tabId,
            id,
            "pending",
            urls.length === 1
                ? "Envoi à la Download Station…"
                : `Envoi de ${urls.length} liens…`,
            urls.length === 1 ? synoShortLabel(urls[0]) : `→ ${target}`,
            0
        );
    }

    // Une fois le signal interrompu, chaque requête restante échoue
    // aussitôt : les URL non traitées ressortent « Envoi annulé ».
    const controller = new AbortController();
    pendingSends.set(id, controller);
    heartbeatSync();
    const results = [];
    for (const url of urls) {
        if (controller.signal.aborted) {
            // Deux abandons très différents : celui que l'utilisateur a
            // demandé par la croix, et celui que nous avons décidé faute
            // de réponse du NAS. Le premier ne se retente pas ; le second
            // laisse des liens jamais tentés, qui doivent rester à portée
            // de clic, sans quoi une série de trois liens n'en proposerait
            // qu'un seul à retenter.
            if (cancelled.has(id)) {
                results.push({ url, ok: false, message: "Envoi annulé." });
                continue;
            }
            const abandon =
                "Envoi abandonné : le NAS ne répondait pas pour le lien " +
                "précédent.";
            results.push({ url, ok: false, message: abandon });
            try {
                await synoLogAdd({
                    url,
                    destination,
                    ok: false,
                    message: abandon,
                });
                await synoPendingAdd({ url, destination, message: abandon });
                await synoBadgeSync();
            } catch (ignore) {
                // La trace est secondaire.
            }
            continue;
        }
        // Chaque tentative est journalisée, réussie ou non : c'est la
        // comparaison des deux qui situe une panne intermittente.
        const debut = Date.now();
        const connexionsAvant = synoLoginsSoFar();
        const trace = (ok, err) => ({
            url,
            destination,
            ok,
            ms: Date.now() - debut,
            code: err ? err.code : null,
            message: err ? err.message : "",
            logins: synoLoginsSoFar() - connexionsAvant,
            loginMs: suivi.loginMs,
        });

        // La connexion peut tarder des minutes : le dire, sinon le bandeau
        // tournerait sans qu'on sache s'il se passe quelque chose.
        const onSlow = () => {
            // La connexion est partagée et peut répondre après coup : ne
            // rien afficher pour un envoi déjà terminé ou abandonné, sinon
            // l'avis rouvrirait une carte que l'on vient de fermer.
            if (!okBanner || !pendingSends.has(id) || controller.signal.aborted) {
                return;
            }
            showBanner(
                tabId,
                id,
                "pending",
                "Le NAS tarde à ouvrir la session, l'envoi attend…",
                synoShortLabel(url),
                0
            ).catch(() => {});
        };
        const suivi = { onSlow, loginMs: 0 };

        let echec = null;
        try {
            await synoCreateTask(
                settings,
                url,
                destination,
                controller.signal,
                suivi
            );
        } catch (err) {
            echec = err;
        }
        results.push(
            echec
                ? { url, ok: false, message: echec.message }
                : { url, ok: true, message: "" }
        );

        // Hors du try : une panne de journalisation ou de stockage ne doit
        // jamais changer le sort d'un envoi qui, lui, a abouti.
        try {
            await synoLogAdd(trace(!echec, echec));
            if (echec && cancelled.has(id)) {
                // Annulé à la main : ni pastille ni ligne à retenter.
                await synoPendingRemove(url, destination);
            } else if (echec) {
                await synoPendingAdd({
                    url,
                    destination,
                    message: echec.message,
                    code: echec.code,
                    // Création expirée : transport faux, expiré vrai.
                    maybeCreated: Boolean(echec.timedOut && !echec.transport),
                });
            } else {
                await synoPendingRemove(url, destination);
            }
            await synoBadgeSync();
        } catch (ignore) {
            // Tant pis pour la trace : l'envoi garde son verdict.
        }

        // NAS injoignable : les URL suivantes échoueraient de la même
        // façon, chacune sur son propre délai. On s'arrête là.
        if (echec && echec.transport) {
            controller.abort();
        }
    }
    pendingSends.delete(id);
    heartbeatSync();

    // `delete` rend true si l'identifiant y était : l'envoi a été annulé
    // depuis la croix, et non abandonné faute de réponse du NAS.
    const wasCancelled = cancelled.delete(id);
    const failures = results.filter((result) => !result.ok);
    if (failures.length > 0 && wasCancelled) {
        // La carte est déjà fermée, et l'utilisateur sait pourquoi.
        return results;
    }
    if (failures.length > 0) {
        // L'heure dans le titre : une bannière d'échec ne se referme plus
        // seule, et sans elle on ne saurait pas si on lit un échec présent
        // ou celui d'il y a vingt minutes.
        const quand = new Date().toLocaleTimeString("fr-FR", {
            hour: "2-digit",
            minute: "2-digit",
        });
        await announce(
            tabId,
            id,
            "error",
            failures.length === results.length
                ? `Échec de l'envoi à ${quand}`
                : `${failures.length} envoi(s) en échec à ${quand}`,
            failures[0].message,
            errorBanner
        );
    } else if (settings.feedback !== "none") {
        await announce(
            tabId,
            id,
            "ok",
            "Ajouté à la Download Station",
            results.length === 1
                ? `${synoShortLabel(results[0].url)} → ${target}`
                : `${results.length} liens → ${target}`,
            okBanner
        );
    }
    return results;
}

/* ------------------------------------------------------------------ */
/* Écouteurs                                                          */
/* ------------------------------------------------------------------ */

browser.contextMenus.onClicked.addListener((info, tab) => {
    const id = String(info.menuItemId);
    if (!id.startsWith(`${MENU_ROOT}|`)) {
        return;
    }
    const destination = id.slice(MENU_ROOT.length + 1);
    const tabId = tab ? tab.id : null;
    const url = pickUrl(info);

    if (!url) {
        announce(
            tabId,
            ++bannerSeq,
            "error",
            "Aucun lien détecté",
            "Faites un clic droit sur un lien, une image, une vidéo, " +
                "ou sur une URL sélectionnée.",
            true
        );
        return;
    }
    sendUrls([url], destination, tabId);
});

/**
 * Clés des échecs en cours de reprise. Un double clic sur « Retenter » ne
 * doit pas envoyer deux fois le même lien.
 */
const retrying = new Set();

/**
 * Battement qui tient la page d'événements éveillée pendant un envoi.
 *
 * Firefox décharge cette page après une trentaine de secondes sans rien à
 * faire, or une création de tâche a droit à 120 s par défaut, le temps que
 * Download Station résolve le lien. Mesuré dans un Firefox sans interface : une
 * création de 10 s aboutit, une de 45 s voit la page déchargée, et l'envoi
 * disparaît sans ligne au journal ni dans la liste — exactement le cas que
 * ce long délai existe pour couvrir.
 *
 * Un appel d'API d'extension remet le compteur d'inactivité à zéro. On en
 * passe un régulièrement tant qu'un envoi est en vol, et rien le reste du
 * temps : la page se rendort dès que le dernier envoi est fini.
 */
const HEARTBEAT_MS = 20000;
let heartbeatTimer = null;

function heartbeatSync() {
    if (pendingSends.size > 0 && heartbeatTimer === null) {
        heartbeatTimer = setInterval(() => {
            browser.runtime.getPlatformInfo().catch(() => {});
        }, HEARTBEAT_MS);
    } else if (pendingSends.size === 0 && heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
}

/**
 * Rejoue un envoi de la liste des échecs. Le travail se fait ici, dans le
 * script de fond, pour qu'il survive à la fermeture du popup.
 */
async function retryPending(url, destination) {
    const cle = synoPendingKey(url, destination);
    if (retrying.has(cle)) {
        return { ok: false, busy: true };
    }
    retrying.add(cle);
    try {
        // sendUrls tient déjà le journal, la liste et la pastille : un
        // succès retire la ligne, un nouvel échec la met à jour.
        const results = await sendUrls([url], destination);
        const premier = results[0] || { ok: false, message: "" };
        return { ok: premier.ok, message: premier.message };
    } finally {
        retrying.delete(cle);
    }
}

/**
 * Oublie un échec sans le retenter.
 *
 * Le popup passe par ici plutôt que d'écrire lui-même : c'est un autre
 * contexte, donc une autre file d'écriture, et deux files ne se protègent
 * pas l'une de l'autre. Toutes les écritures de la liste se font ici.
 */
async function forgetPending(url, destination) {
    const retire = await synoPendingRemove(url, destination);
    await synoBadgeSync();
    return { ok: retire };
}

browser.runtime.onMessage.addListener((message) => {
    if (!message) {
        return undefined;
    }
    if (message.type === "send") {
        return sendUrls(message.urls, message.destination);
    }
    if (message.type === "forget") {
        return forgetPending(message.url, message.destination);
    }
    if (message.type === "retry") {
        return retryPending(message.url, message.destination);
    }
    if (message.type === "cancel") {
        const controller = pendingSends.get(message.id);
        if (controller) {
            cancelled.add(message.id);
            controller.abort();
        }
    }
    return undefined;
});

browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") {
        return;
    }
    if (changes.destinations) {
        buildMenus();
    }
    // Firefox annonce toutes les clés enregistrées, même inchangées. Sans
    // comparer, « Tester la connexion » ferait échouer l'envoi qui attend
    // sa session au même moment.
    const credentialKeys = ["protocol", "host", "port", "username", "password"];
    const change = (key) =>
        key in changes && changes[key].oldValue !== changes[key].newValue;
    if (credentialKeys.some(change)) {
        synoDropSession();
    }
});

browser.runtime.onInstalled.addListener(buildMenus);
browser.runtime.onStartup.addListener(buildMenus);
buildMenus();
// Le script de fond est une page d'événements : Firefox la décharge entre
// deux envois, et la pastille doit être repeinte à chaque réveil.
synoBadgeSync();

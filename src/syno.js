"use strict";

/**
 * syno.js — Client de l'API Synology DSM 7 pour la Download Station.
 *
 * APIs utilisées :
 *     SYNO.API.Auth              v7  login              (entry.cgi)
 *     SYNO.DownloadStation.Task  v1  create             (DownloadStation/task.cgi)
 *     SYNO.DownloadStation2.Task v2  create             (entry.cgi, repli)
 *     SYNO.DownloadStation.Info  v1  getinfo/getconfig  (DownloadStation/info.cgi)
 *     SYNO.FileStation.List      v2  list_share         (entry.cgi)
 *
 * Le SID est passé en paramètre `_sid` et les requêtes partent avec
 * `credentials: "omit"` : pas de cookie DSM, donc pas de SynoToken CSRF à gérer.
 *
 * Ce fichier est chargé en script classique (pas de module) : ses constantes
 * de premier niveau sont visibles depuis background.js, options.js et popup.js.
 */

const SYNO_DEFAULTS = {
    protocol: "https",
    host: "",
    port: 5001,
    username: "",
    password: "",
    deviceId: "",
    destinations: [],
    feedback: "banner",
    loginTimeout: 180,
    createTimeout: 120,
};

/**
 * Délai des requêtes ordinaires, info et partages. Elles se jouent entre
 * Firefox et DSM, session ouverte, et répondent en quelques dizaines de
 * millisecondes. Les dépasser signifie vraiment que le NAS ne répond pas.
 */
const SYNO_TIMEOUT_MS = 15000;

/** Passé ce temps, on annonce que la connexion tarde, sans l'interrompre. */
const SYNO_SLOW_MS = SYNO_TIMEOUT_MS;

/**
 * Bornes des deux attentes réglables, en secondes : `loginTimeout`, le temps
 * laissé au NAS pour ouvrir une session, et `createTimeout`, celui
 * laissé à Download Station pour créer une tâche.
 *
 * Elles se règlent parce qu'aucune valeur ne vaut pour tous, ni même pour un
 * seul NAS : le même ouvre une session en trois secondes, ou la garde en
 * attente de 16 à 158 s avant de la valider. La création, elle, attend que
 * Download Station ait résolu le lien, ce qui dépend de la source.
 *
 * Le plafond reste sous les 300 s où Firefox coupe de lui-même une requête
 * sans réponse (`network.http.response.timeout`) : à égalité, sa coupure
 * passerait pour un NAS injoignable.
 */
const SYNO_WAIT_MIN_S = 30;
const SYNO_WAIT_MAX_S = 290;

/** Une attente saisie, ramenée dans ses bornes ; vide ou illisible = défaut. */
function synoWaitSeconds(name, value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return SYNO_DEFAULTS[name];
    }
    return Math.min(SYNO_WAIT_MAX_S, Math.max(SYNO_WAIT_MIN_S, seconds));
}

function synoWaitMs(settings, name) {
    return Math.round(synoWaitSeconds(name, settings[name]) * 1000);
}

class SynoError extends Error {
    /**
     * `transport` marque un échec survenu avant toute réponse de DSM — NAS
     * injoignable, délai dépassé, envoi annulé. Réessayer une autre URL de
     * la même série ne servirait alors à rien.
     *
     * `timedOut` isole le silence : la requête est partie, le NAS a pu la
     * traiter, et l'on n'en sait rien.
     */
    constructor(message, code = null, transport = false, timedOut = false) {
        super(message);
        this.name = "SynoError";
        this.code = code;
        this.transport = transport;
        this.timedOut = timedOut;
    }
}

/** Codes communs à toutes les APIs DSM. */
const ERRORS_COMMON = {
    100: "Erreur inconnue côté DSM",
    101: "Paramètre invalide",
    102: "API absente du NAS (Download Station est-il installé ?)",
    103: "Méthode inexistante",
    104: "Version d'API non supportée par ce DSM",
    105: "Accès refusé : ce compte DSM n'a probablement pas les droits sur Download Station",
    106: "Session expirée",
    107: "Session interrompue par une autre connexion",
    119: "Session invalide (SID refusé)",
};

/** Codes spécifiques à SYNO.API.Auth. */
const ERRORS_AUTH = {
    400: "Identifiant ou mot de passe incorrect",
    401: "Compte DSM désactivé",
    402: "Permissions refusées",
    403: "Double authentification requise : saisissez un code 2FA",
    404: "Code 2FA incorrect",
    406: "Double authentification obligatoire sur ce compte",
    407: "Adresse IP bloquée par le NAS",
    408: "Mot de passe expiré",
    409: "Mot de passe expiré",
    410: "Le mot de passe doit être changé dans DSM",
    411: "Compte verrouillé après trop d'échecs",
};

/** Codes spécifiques à SYNO.DownloadStation.Task. */
const ERRORS_TASK = {
    400: "Échec de l'envoi du fichier",
    401: "Nombre maximum de tâches atteint",
    402: "Destination refusée (droits insuffisants sur le dossier)",
    403: "Le dossier de destination n'existe pas",
    404: "Identifiant de tâche invalide",
    405: "Action invalide",
    406: "Aucune destination par défaut définie dans Download Station",
    407: "Impossible de définir la destination",
    408: "Le fichier n'existe pas",
};

/** Codes renvoyés par une session devenue caduque : on retente une fois. */
const ERRORS_RETRYABLE = [106, 107, 119];

/**
 * Le 105 est à double sens. DSM le rend quand le compte n'a pas les droits
 * sur Download Station, et c'est ce que dit son libellé ; mais il le rend
 * aussi, au lieu d'un 106 ou d'un 119, quand on lui présente le SID d'une
 * session qu'il a oubliée — après une nuit d'hibernation du NAS, par
 * exemple.
 *
 * Les deux se séparent en essayant : un compte sans droits refusera tout
 * autant la connexion neuve, une session morte non. On ne rejoue donc le
 * 105 que si le SID venait du cache, et si le second échoue aussi, c'est
 * bien de droits qu'il s'agit et le libellé devient juste.
 */
const ERROR_SESSION_OR_RIGHTS = 105;

function describeError(code, table) {
    return table[code] || ERRORS_COMMON[code] || `Erreur DSM ${code}`;
}

function synoBaseUrl(settings) {
    return `${settings.protocol}://${settings.host}:${settings.port}/webapi`;
}

/**
 * Motif de permission d'hôte pour ce NAS.
 * Les match patterns WebExtension ignorent le port : ne pas l'inclure.
 */
function synoOriginPattern(settings) {
    return `${settings.protocol}://${settings.host}/*`;
}

async function synoLoadSettings() {
    // `feedback: null` distingue « jamais réglé » de la valeur par défaut,
    // ce qui permet de reprendre l'ancien booléen `notify` une seule fois.
    const settings = await browser.storage.local.get({
        ...SYNO_DEFAULTS,
        feedback: null,
        notify: true,
    });
    if (settings.feedback === null) {
        settings.feedback = settings.notify === false ? "none" : "banner";
    }
    settings.port = Number(settings.port) || 5001;
    for (const name of ["loginTimeout", "createTimeout"]) {
        settings[name] = synoWaitSeconds(name, settings[name]);
    }
    if (!Array.isArray(settings.destinations)) {
        settings.destinations = [];
    }
    return settings;
}

/**
 * Traduit l'échec d'un `fetch` : interruption, délai dépassé, ou réseau.
 *
 * Le drapeau `transport` dit à l'appelant s'il faut renoncer aux liens
 * suivants. Un NAS injoignable le mérite ; une création qui traîne, non,
 * car la lenteur vient de la source du lien et la source suivante peut
 * très bien répondre tout de suite. `creating` les distingue : les deux
 * attentes se règlent, leur durée ne dit plus de laquelle il s'agit.
 */
function synoNetworkError(settings, err, timeout, creating) {
    const where = `${settings.host}:${settings.port}`;
    if (err.name === "AbortError") {
        return new SynoError("Envoi annulé.", null, true);
    }
    if (err.name === "TimeoutError" && creating) {
        return new SynoError(
            "Download Station n'a pas répondu en " +
                `${timeout / 1000} s. Le NAS met ce temps à résoudre un ` +
                "lien dont la source ne répond pas. La tâche a pu être " +
                "créée malgré cette erreur : vérifiez dans Download Station.",
            null,
            false,
            true
        );
    }
    if (err.name === "TimeoutError") {
        // Ne rien affirmer : un NAS allumé et joignable peut très bien
        // mettre plus que cela à répondre quand il est occupé.
        return new SynoError(
            `Pas de réponse de ${where} en ${timeout / 1000} s.`,
            null,
            true,
            true
        );
    }
    return new SynoError(
        `NAS injoignable sur ${where}. ` +
            "Vérifiez l'adresse et le port, et acceptez une fois le " +
            "certificat du NAS dans Firefox (voir le README).",
        null,
        true
    );
}

/**
 * Une requête vers le NAS, bornée par `timeout`.
 * `signal` permet en plus à l'appelant de l'interrompre.
 */
async function synoRequest(
    settings,
    cgi,
    params,
    {
        method = "POST",
        signal = null,
        timeout = SYNO_TIMEOUT_MS,
        creating = false,
    } = {}
) {
    const url = `${synoBaseUrl(settings)}/${cgi}`;
    const body = new URLSearchParams(params);
    const signals = [AbortSignal.timeout(timeout)];
    if (signal) {
        signals.push(signal);
    }
    const init = { credentials: "omit", signal: AbortSignal.any(signals) };
    let response;

    try {
        if (method === "GET") {
            response = await fetch(`${url}?${body.toString()}`, init);
        } else {
            response = await fetch(url, {
                ...init,
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body,
            });
        }
    } catch (err) {
        throw synoNetworkError(settings, err, timeout, creating);
    }

    if (!response.ok) {
        throw new SynoError(`Le NAS a répondu HTTP ${response.status}`);
    }
    return response.json();
}

/* ------------------------------------------------------------------ */
/* Session                                                            */
/* ------------------------------------------------------------------ */

let synoSession = null;

/**
 * Connexion en cours, partagée. Deux envois lancés ensemble sans session
 * ouverte en ouvraient deux, ce qui doublait la charge sur l'opération DSM
 * la plus lente, justement celle qui expire.
 */
let synoLoginFlight = null;

/**
 * Génération des identifiants. Changer de compte ou de mot de passe
 * l'incrémente : une connexion déjà en vol, ouverte avec les anciens, ne
 * doit pas voir son SID enregistré sous la nouvelle. La clé de session ne
 * peut pas servir à cela, elle ne contient pas le mot de passe.
 */
let synoSessionGen = 0;

/**
 * Nombre de connexions DSM ouvertes depuis le chargement du script. Un envoi
 * qui en consomme une a trouvé sa session caduque : c'est la signature d'une
 * session reprise par un autre client (code 107), que le journal rapporte.
 */
let synoLoginCount = 0;

function synoLoginsSoFar() {
    return synoLoginCount;
}

function synoSessionKey(settings) {
    return `${synoBaseUrl(settings)}|${settings.username}`;
}

/**
 * Ouvre une session DSM.
 *
 * Si `otpCode` est fourni, on demande en plus un jeton d'appareil (`did`)
 * que l'on stocke : les connexions suivantes n'auront plus besoin du code 2FA.
 *
 * Elle attend `loginTimeout` en une seule fois. C'est la seule opération que
 * DSM fasse attendre alors que tout le reste répond.
 */
async function synoLogin(settings, otpCode = "") {
    if (!settings.host || !settings.username) {
        throw new SynoError(
            "Configurez d'abord l'adresse du NAS et le compte DSM."
        );
    }

    const params = {
        api: "SYNO.API.Auth",
        version: "7",
        method: "login",
        account: settings.username,
        passwd: settings.password,
        session: "DownloadStation",
        format: "sid",
    };

    if (otpCode) {
        params.otp_code = otpCode;
        params.enable_device_token = "yes";
        params.device_name = "Firefox SynoDL";
    } else if (settings.deviceId) {
        params.device_id = settings.deviceId;
    }

    const timeout = synoWaitMs(settings, "loginTimeout");
    let json;
    try {
        json = await synoRequest(settings, "entry.cgi", params, { timeout });
    } catch (err) {
        if (!err.timedOut) {
            throw err;
        }
        throw new SynoError(
            `${settings.host}:${settings.port} n'a pas ouvert de session en ` +
                `${timeout / 1000} s. Le NAS est peut-être trop occupé, ` +
                "éteint ou hors du réseau. Cette attente se change dans les " +
                "réglages de l'extension.",
            null,
            true,
            true
        );
    }
    if (!json.success) {
        const code = json.error && json.error.code;
        throw new SynoError(describeError(code, ERRORS_AUTH), code);
    }
    synoLoginCount += 1;
    return { sid: json.data.sid, deviceId: json.data.did || "" };
}

/**
 * Rend un SID, en ouvrant une session si besoin.
 *
 * `suivi` est facultatif. Sa fonction `onSlow` est appelée si la connexion
 * tarde, pour que l'écran le dise. Son champ `loginMs` reçoit le temps passé
 * à attendre la session, que le journal sépare de celui de la création.
 */
async function synoGetSid(
    settings,
    force = false,
    signal = null,
    suivi = null
) {
    const key = synoSessionKey(settings);
    if (!force) {
        const connue = await synoSessionLoad();
        if (connue && connue.key === key) {
            return { sid: connue.sid, recycle: true };
        }
    }

    const generation = synoSessionGen;
    const debut = Date.now();
    let ouverte;
    try {
        ouverte = await synoLoginShared(
            settings,
            key,
            signal,
            suivi && suivi.onSlow
        );
    } finally {
        if (suivi) {
            suivi.loginMs = (suivi.loginMs || 0) + Date.now() - debut;
        }
    }
    const { sid, deviceId } = ouverte;
    if (generation !== synoSessionGen) {
        throw new SynoError(
            "Les réglages ont changé pendant la connexion. Réessayez.",
            null,
            true
        );
    }
    if (deviceId && deviceId !== settings.deviceId) {
        await browser.storage.local.set({ deviceId });
    }
    await synoSessionSave({ key, sid });
    return { sid, recycle: false };
}

/**
 * Relit le SID dans `storage.session`.
 *
 * La page de fond est une page d'événements : Firefox la décharge après une
 * demi-minute d'inactivité, et la variable meurt avec elle. Chaque envoi un
 * peu espacé se reconnectait donc, multipliant les connexions — et la
 * connexion est précisément ce qui expire. `storage.session` vit en mémoire
 * et ne touche pas le disque : un jeton de session n'a rien à y faire.
 */
async function synoSessionLoad() {
    if (synoSession) {
        return synoSession;
    }
    if (!browser.storage.session) {
        return null;
    }
    try {
        const { session } = await browser.storage.session.get({
            session: null,
        });
        if (session && session.key && session.sid) {
            synoSession = session;
        }
    } catch (ignore) {
        // Sans elle on retombe sur l'ancien comportement : une connexion.
    }
    return synoSession;
}

async function synoSessionSave(session) {
    synoSession = session;
    if (!browser.storage.session) {
        return;
    }
    try {
        await browser.storage.session.set({ session });
    } catch (ignore) {
        // La session reste en mémoire pour cette vie de la page.
    }
}

/**
 * Le SID en cache est périmé — DSM l'a refusé. Une connexion déjà en vol
 * reste bonne à partager : elle rendra un SID neuf de toute façon. L'effacer
 * ferait rouvrir une connexion à chacun des envois qui viennent d'essuyer le
 * même refus, là où une seule suffit.
 */
async function synoResetSession() {
    synoSession = null;
    if (!browser.storage.session) {
        return;
    }
    try {
        await browser.storage.session.remove("session");
    } catch (ignore) {
        // Rien à faire : la copie en mémoire est déjà effacée.
    }
}

/** Les identifiants ont changé : même une connexion en vol ne vaut plus. */
async function synoDropSession() {
    synoSessionGen += 1;
    synoLoginFlight = null;
    await synoResetSession();
}

/**
 * Attend une connexion partagée sans pouvoir la tuer.
 *
 * La croix d'un envoi rend la main tout de suite à celui qui l'a cliquée,
 * mais ne doit pas emporter la connexion qu'un autre envoi attend encore.
 */
function synoAwaitShared(promesse, signal) {
    if (!signal) {
        return promesse;
    }
    if (signal.aborted) {
        return Promise.reject(new SynoError("Envoi annulé.", null, true));
    }
    return new Promise((resolve, reject) => {
        const parti = () =>
            reject(new SynoError("Envoi annulé.", null, true));
        signal.addEventListener("abort", parti, { once: true });
        promesse.then(resolve, reject).finally(() => {
            signal.removeEventListener("abort", parti);
        });
    });
}

/**
 * Une seule connexion en vol, quel que soit le nombre d'envois en attente.
 *
 * Elle ne porte aucun signal d'appelant : elle est partagée, et personne ne
 * doit pouvoir l'interrompre pour les autres. Son propre délai la borne.
 *
 * Elle n'est jamais relancée. DSM garde les connexions qu'il ne traite pas
 * tout de suite et les valide ensemble, même celles que l'on a abandonnées :
 * en envoyer une seconde ne la fait pas passer plus tôt et ouvre une session
 * de trop. On dit donc seulement, passé SYNO_SLOW_MS, que le NAS tarde.
 */
function synoLoginShared(settings, key, signal, onSlow) {
    if (!synoLoginFlight || synoLoginFlight.key !== key) {
        const vol = {
            key,
            promesse: synoLogin(settings),
            avis: [],
            tarde: false,
        };
        // Tous ceux qui attendent sont prévenus, pas seulement celui qui a
        // ouvert la connexion : les autres resteraient sur un bandeau qui
        // tourne sans rien dire.
        const minuterie = setTimeout(() => {
            vol.tarde = true;
            for (const prevenir of vol.avis) {
                try {
                    prevenir();
                } catch (ignore) {
                    // Prévenir l'écran ne fait jamais échouer un envoi.
                }
            }
        }, SYNO_SLOW_MS);
        synoLoginFlight = vol;
        // Le ménage se fait sur une chaîne déjà rattrapée : un `finally`
        // posé sur la promesse brute en rendrait une autre, rejetée et sans
        // gestionnaire, si tous les appelants sont repartis.
        vol.promesse
            .catch(() => {})
            .then(() => {
                clearTimeout(minuterie);
                if (synoLoginFlight === vol) {
                    synoLoginFlight = null;
                }
            });
    }
    if (onSlow) {
        synoLoginFlight.avis.push(onSlow);
        if (synoLoginFlight.tarde) {
            onSlow();
        }
    }
    return synoAwaitShared(synoLoginFlight.promesse, signal);
}

async function synoWithSession(
    settings,
    callback,
    signal = null,
    suivi = null
) {
    const { sid, recycle } = await synoGetSid(settings, false, signal, suivi);
    try {
        return await callback(sid);
    } catch (err) {
        const rejouable =
            err instanceof SynoError &&
            (ERRORS_RETRYABLE.includes(err.code) ||
                (err.code === ERROR_SESSION_OR_RIGHTS && recycle));
        if (!rejouable) {
            throw err;
        }
        await synoResetSession();
        const neuf = await synoGetSid(settings, true, signal, suivi);
        return callback(neuf.sid);
    }
}

/* ------------------------------------------------------------------ */
/* Download Station                                                   */
/* ------------------------------------------------------------------ */

/**
 * Ajoute une tâche de téléchargement.
 *
 * `url` accepte http(s), ftp, magnet, ed2k… `destination` est un chemin
 * relatif à la racine des partages, sans slash initial (ex. `video/Films`).
 * Vide = destination par défaut de Download Station. Interrompre `signal`
 * abandonne l'envoi, quelle que soit l'étape en cours. `suivi` rapporte
 * l'attente de la session (voir `synoGetSid`). Une création expirée n'est
 * jamais rejouée, puisqu'un second essai créerait un doublon.
 */
async function synoCreateTask(
    settings,
    url,
    destination = "",
    signal = null,
    suivi = null
) {
    return synoWithSession(
        settings,
        async (sid) => {
            const params = {
                api: "SYNO.DownloadStation.Task",
                version: "1",
                method: "create",
                uri: url,
                _sid: sid,
            };
            if (destination) {
                params.destination = destination;
            }

            const json = await synoRequest(
                settings,
                "DownloadStation/task.cgi",
                params,
                {
                    signal,
                    timeout: synoWaitMs(settings, "createTimeout"),
                    creating: true,
                }
            );
            if (json.success) {
                return;
            }

            const code = json.error && json.error.code;
            // Certains DSM récents ne servent plus `create` que via
            // DownloadStation2.
            if ([102, 103, 104].includes(code)) {
                return synoCreateTaskV2(settings, sid, url, destination, signal);
            }
            throw new SynoError(describeError(code, ERRORS_TASK), code);
        },
        signal,
        suivi
    );
}

/**
 * Repli sur SYNO.DownloadStation2.Task.
 * Cette API est déclarée `requestFormat: JSON` : chaque valeur de paramètre
 * doit être du JSON, donc les chaînes portent leurs guillemets.
 */
async function synoCreateTaskV2(settings, sid, url, destination, signal) {
    const params = {
        api: "SYNO.DownloadStation2.Task",
        version: "2",
        method: "create",
        type: JSON.stringify("url"),
        url: JSON.stringify([url]),
        create_list: "false",
        _sid: sid,
    };
    if (destination) {
        params.destination = JSON.stringify(destination);
    }

    const json = await synoRequest(settings, "entry.cgi", params, {
        signal,
        timeout: synoWaitMs(settings, "createTimeout"),
        creating: true,
    });
    if (!json.success) {
        const code = json.error && json.error.code;
        throw new SynoError(describeError(code, ERRORS_TASK), code);
    }
}

/** Version de Download Station (`version_string`). */
async function synoGetInfo(settings, suivi = null) {
    return synoWithSession(
        settings,
        async (sid) => {
            const json = await synoRequest(
                settings,
                "DownloadStation/info.cgi",
                {
                    api: "SYNO.DownloadStation.Info",
                    version: "1",
                    method: "getinfo",
                    _sid: sid,
                },
                { method: "GET" }
            );
            if (!json.success) {
                const code = json.error && json.error.code;
                throw new SynoError(describeError(code, ERRORS_TASK), code);
            }
            return json.data;
        },
        null,
        suivi
    );
}

/** Configuration de Download Station (dont `default_destination`). */
async function synoGetConfig(settings) {
    return synoWithSession(settings, async (sid) => {
        const json = await synoRequest(
            settings,
            "DownloadStation/info.cgi",
            {
                api: "SYNO.DownloadStation.Info",
                version: "1",
                method: "getconfig",
                _sid: sid,
            },
            { method: "GET" }
        );
        if (!json.success) {
            const code = json.error && json.error.code;
            throw new SynoError(describeError(code, ERRORS_TASK), code);
        }
        return json.data;
    });
}

/** Liste des dossiers partagés, sans slash initial. Nécessite File Station. */
async function synoListShares(settings, suivi = null) {
    return synoWithSession(
        settings,
        async (sid) => {
            const json = await synoRequest(
                settings,
                "entry.cgi",
                {
                    api: "SYNO.FileStation.List",
                    version: "2",
                    method: "list_share",
                    _sid: sid,
                },
                { method: "GET" }
            );
            if (!json.success) {
                const code = json.error && json.error.code;
                throw new SynoError(describeError(code, ERRORS_COMMON), code);
            }
            return (json.data.shares || []).map((share) =>
                share.path.replace(/^\//, "")
            );
        },
        null,
        suivi
    );
}

/* ------------------------------------------------------------------ */
/* Pastille d'échecs                                                  */
/* ------------------------------------------------------------------ */

/**
 * Une bannière vit dans une page, donc elle meurt avec elle : fermer
 * l'onglet ou changer de site emporte l'échec avant qu'il soit lu. Les
 * échecs en attente vivent dans le stockage, se listent dans le popup et se
 * comptent sur le bouton de la barre d'outils, qui, lui, reste là.
 */
const SYNO_BADGE_COLOR = "#b42318";

/** Nom de fichier lisible, quel que soit le schéma. */
function synoShortLabel(url) {
    if (url.startsWith("magnet:")) {
        const name = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get(
            "dn"
        );
        return name || "lien magnet";
    }
    try {
        const path = new URL(url).pathname;
        const last = decodeURIComponent(
            path.split("/").filter(Boolean).pop() || ""
        );
        return last || url;
    } catch (err) {
        return url;
    }
}

/**
 * File des écritures du stockage.
 *
 * Journal et liste des échecs se lisent en entier, se modifient, puis se
 * réécrivent en entier. Deux envois parallèles qui finissent ensemble
 * liraient le même tableau, et le second écraserait la ligne du premier.
 * Les faire passer un par un coûte quelques millisecondes et supprime la
 * course.
 *
 * Cela ne vaut qu'au sein d'un script : le popup et la page de fond sont
 * deux contextes séparés, chacun avec sa file. C'est pourquoi le popup ne
 * retire pas une ligne lui-même et le demande à la page de fond.
 */
let synoStoreQueue = Promise.resolve();

function synoStoreSerial(travail) {
    const suite = synoStoreQueue.then(travail, travail);
    // Un échec ne doit pas bloquer la file derrière lui.
    synoStoreQueue = suite.then(
        () => undefined,
        () => undefined
    );
    return suite;
}

/** Échecs retenus pour être retentés. Au-delà, les plus anciens tombent. */
const SYNO_PENDING_MAX = 50;

/**
 * Identité d'un échec : le lien et sa destination. Deux échecs du même
 * envoi mettent la même ligne à jour au lieu d'en empiler deux.
 */
function synoPendingKey(url, destination) {
    return `${url}\u0000${destination || ""}`;
}

async function synoPendingRead() {
    const { pending } = await browser.storage.local.get({ pending: [] });
    return Array.isArray(pending) ? pending : [];
}

/**
 * Inscrit un échec, ou met à jour le sien s'il existe déjà.
 *
 * Le lien est gardé entier, contrairement au journal qui le tronque : on
 * retentera depuis cette liste, et un magnet tronqué ne vaut rien.
 */
async function synoPendingAdd(entry) {
    return synoStoreSerial(async () => {
        const pending = await synoPendingRead();
        const cle = synoPendingKey(entry.url, entry.destination);
        const ligne = {
            t: Date.now(),
            url: entry.url,
            destination: entry.destination || "",
            message: entry.message || "",
            code: entry.code === undefined ? null : entry.code,
            // Une création expirée a pu aboutir côté NAS : le redire avant de
            // retenter évite un doublon de téléchargement.
            maybeCreated: Boolean(entry.maybeCreated),
        };
        const index = pending.findIndex(
            (e) => synoPendingKey(e.url, e.destination) === cle
        );
        if (index >= 0) {
            pending[index] = ligne;
        } else {
            pending.push(ligne);
        }
        await browser.storage.local.set({
            pending: pending.slice(-SYNO_PENDING_MAX),
        });
    });
}

/** Retire un échec : retenté avec succès, ou écarté à la main. */
async function synoPendingRemove(url, destination) {
    return synoStoreSerial(async () => {
        const pending = await synoPendingRead();
        const cle = synoPendingKey(url, destination);
        const reste = pending.filter(
            (e) => synoPendingKey(e.url, e.destination) !== cle
        );
        if (reste.length !== pending.length) {
            await browser.storage.local.set({ pending: reste });
        }
        return reste.length !== pending.length;
    });
}

async function synoPendingClear() {
    await browser.storage.local.set({ pending: [] });
}

async function synoBadgePaint(total) {
    const action = browser.action || browser.browserAction;
    if (!action) {
        return;
    }
    await action.setBadgeBackgroundColor({ color: SYNO_BADGE_COLOR });
    // Firefox seul expose setBadgeTextColor : absent ailleurs, on s'en passe.
    if (action.setBadgeTextColor) {
        await action.setBadgeTextColor({ color: "#ffffff" });
    }
    await action.setBadgeText({ text: total > 0 ? String(total) : "" });
}

/**
 * Aligne la pastille sur la liste des échecs en attente. Un seul chiffre à
 * tenir, donc aucun risque de le voir diverger de ce que montre le popup.
 */
async function synoBadgeSync() {
    await synoBadgePaint((await synoPendingRead()).length);
}

/* ------------------------------------------------------------------ */
/* Journal de diagnostic                                              */
/* ------------------------------------------------------------------ */

/** Nombre d'entrées conservées. Au-delà, les plus anciennes tombent. */
const SYNO_LOG_MAX = 300;

/** Un lien peut être très long (magnet) : on n'en garde que de quoi le situer. */
const SYNO_LOG_URL_MAX = 180;

/**
 * Ajoute une entrée au journal.
 *
 * Le journal sert à distinguer des échecs qui se ressemblent à l'écran :
 * le code DSM, la durée et le nombre de connexions ouvertes séparent une
 * session reprise par un autre client d'une limite de tâches ou d'un réseau
 * qui lâche. Aucun identifiant n'y entre.
 */
async function synoLogAdd(entry) {
    return synoStoreSerial(async () => {
        const { log } = await browser.storage.local.get({ log: [] });
        const entries = Array.isArray(log) ? log : [];
        entries.push({
            t: Date.now(),
            url: String(entry.url || "").slice(0, SYNO_LOG_URL_MAX),
            destination: entry.destination || "",
            ok: Boolean(entry.ok),
            ms: Math.round(entry.ms || 0),
            code: entry.code === undefined ? null : entry.code,
            message: entry.message || "",
            logins: entry.logins || 0,
            loginMs: Math.round(entry.loginMs || 0),
        });
        await browser.storage.local.set({
            log: entries.slice(-SYNO_LOG_MAX),
        });
    });
}

/** Entrées du journal, de la plus récente à la plus ancienne. */
async function synoLogRead() {
    const { log } = await browser.storage.local.get({ log: [] });
    return (Array.isArray(log) ? log : []).slice().reverse();
}

async function synoLogClear() {
    await browser.storage.local.set({ log: [] });
}

/** Le journal en texte, pour le presse-papiers. */
function synoLogAsText(entries, settings) {
    const lignes = [
        `SynoDL ${browser.runtime.getManifest().version} — journal`,
        `NAS : ${settings.protocol}://${settings.host}:${settings.port}`,
        `${entries.length} entrée(s), de la plus récente à la plus ancienne`,
        "",
    ];
    for (const e of entries) {
        const quand = new Date(e.t).toISOString();
        const issue = e.ok ? "OK " : "ÉCHEC";
        const code = e.code === null ? "-" : `DSM ${e.code}`;
        lignes.push(
            `${quand}  ${issue}  ${String(e.ms).padStart(6)} ms  ${code}` +
                `  connexions:${e.logins}  attente:${e.loginMs || 0} ms` +
                `  → ${e.destination || "(défaut)"}`
        );
        lignes.push(`    ${e.url}`);
        if (e.message) {
            lignes.push(`    ${e.message}`);
        }
    }
    return lignes.join("\n");
}

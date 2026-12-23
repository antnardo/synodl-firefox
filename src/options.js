"use strict";

/**
 * options.js — Page de réglages.
 *
 * `browser.permissions.request()` doit être le premier appel du gestionnaire
 * de clic : tout `await` antérieur ferait perdre le geste utilisateur et
 * Firefox refuserait la demande.
 */

const fields = {
    protocol: document.getElementById("protocol"),
    host: document.getElementById("host"),
    port: document.getElementById("port"),
    username: document.getElementById("username"),
    password: document.getElementById("password"),
    otp: document.getElementById("otp"),
    destinations: document.getElementById("destinations"),
    feedback: document.getElementById("feedback"),
    loginTimeout: document.getElementById("login-timeout"),
    createTimeout: document.getElementById("create-timeout"),
};

const statusBox = document.getElementById("status");
const deviceState = document.getElementById("device-state");
const sharesBox = document.getElementById("shares");
const logBox = document.getElementById("log");
const logStatus = document.getElementById("log-status");

function setStatus(message, kind = "") {
    statusBox.textContent = message;
    statusBox.className = `status ${kind}`;
}

function parseDestinations(text) {
    return text
        .split("\n")
        .map((line) => line.trim().replace(/^\/+|\/+$/g, ""))
        .filter(Boolean);
}

/**
 * Nettoie l'adresse saisie : protocole, chemin et port collés sont retirés.
 * Un port trouvé dans l'adresse est renvoyé à part pour alimenter son champ.
 */
function splitHost(raw) {
    const cleaned = raw
        .trim()
        .replace(/^[a-z]+:\/\//i, "")
        .replace(/\/.*$/, "");
    const match = cleaned.match(/^(.*?):(\d+)$/);
    if (match) {
        return { host: match[1], port: Number(match[2]) };
    }
    return { host: cleaned, port: 0 };
}

function readForm() {
    const address = splitHost(fields.host.value);
    if (address.port) {
        fields.host.value = address.host;
        fields.port.value = address.port;
    }
    // Le champ montre la valeur retenue, pas celle que l'on a dépassée.
    for (const name of ["loginTimeout", "createTimeout"]) {
        fields[name].value = synoWaitSeconds(name, fields[name].value);
    }
    return {
        protocol: fields.protocol.value,
        host: address.host,
        port: address.port || Number(fields.port.value) || 5001,
        username: fields.username.value.trim(),
        password: fields.password.value,
        destinations: parseDestinations(fields.destinations.value),
        feedback: fields.feedback.value,
        loginTimeout: Number(fields.loginTimeout.value),
        createTimeout: Number(fields.createTimeout.value),
    };
}

async function restore() {
    const settings = await synoLoadSettings();
    fields.protocol.value = settings.protocol;
    fields.host.value = settings.host;
    fields.port.value = settings.port;
    fields.username.value = settings.username;
    fields.password.value = settings.password;
    fields.destinations.value = settings.destinations.join("\n");
    fields.feedback.value = settings.feedback;
    fields.loginTimeout.value = settings.loginTimeout;
    fields.createTimeout.value = settings.createTimeout;
    deviceState.textContent = settings.deviceId
        ? "Un jeton d'appareil est enregistré : le code 2FA n'est plus demandé."
        : "";
}

/**
 * Valide le formulaire, demande la permission d'hôte et enregistre.
 * Retourne les réglages enregistrés, ou null si l'opération a échoué.
 */
async function persist() {
    const settings = readForm();

    if (!settings.host) {
        setStatus("Renseignez l'adresse du NAS.", "ko");
        return null;
    }
    if (!settings.username) {
        setStatus("Renseignez le compte DSM.", "ko");
        return null;
    }

    const origins = [synoOriginPattern(settings)];
    let granted = false;
    try {
        granted = await browser.permissions.request({ origins });
    } catch (err) {
        setStatus(`Adresse de NAS invalide : ${err.message}`, "ko");
        return null;
    }
    if (!granted) {
        setStatus(
            "Firefox doit autoriser l'extension à contacter " +
                `${settings.host} pour fonctionner.`,
            "ko"
        );
        return null;
    }

    await browser.storage.local.set(settings);

    const otp = fields.otp.value.trim();
    if (otp) {
        setStatus("Connexion au NAS…");
        try {
            const { deviceId } = await synoLogin(settings, otp);
            await browser.storage.local.set({ deviceId });
            settings.deviceId = deviceId;
            fields.otp.value = "";
            deviceState.textContent = deviceId
                ? "Un jeton d'appareil est enregistré : le code 2FA n'est plus demandé."
                : "Le NAS n'a pas renvoyé de jeton d'appareil.";
        } catch (err) {
            setStatus(err.message, "ko");
            return null;
        }
    } else {
        const stored = await synoLoadSettings();
        settings.deviceId = stored.deviceId;
    }

    return settings;
}

async function onSave() {
    setStatus("");
    const settings = await persist();
    if (settings) {
        setStatus("Réglages enregistrés.", "ok");
    }
}

/** Un NAS occupé peut garder la connexion en attente : le dire. */
const suiviConnexion = {
    onSlow: () =>
        setStatus("Le NAS tarde à ouvrir la session, encore un peu de patience…"),
};

async function onTest() {
    setStatus("");
    const settings = await persist();
    if (!settings) {
        return;
    }

    setStatus("Connexion au NAS…");
    try {
        await synoResetSession();
        // Séquentiel : deux connexions simultanées sur la même session DSM
        // invalideraient l'une l'autre (erreur 107).
        const info = await synoGetInfo(settings, suiviConnexion);
        const config = await synoGetConfig(settings);
        setStatus(
            `Connecté. Download Station ${info.version_string || info.version}\n` +
                `Destination par défaut du NAS : ` +
                `${config.default_destination || "(aucune)"}`,
            "ok"
        );
    } catch (err) {
        setStatus(err.message, "ko");
    }
}

async function onLoadShares() {
    setStatus("");
    const settings = await persist();
    if (!settings) {
        return;
    }

    sharesBox.textContent = "";
    try {
        const shares = await synoListShares(settings, suiviConnexion);
        if (shares.length === 0) {
            setStatus("Aucun dossier partagé visible par ce compte.", "ko");
            return;
        }
        for (const share of shares) {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = share;
            button.addEventListener("click", () => {
                const current = parseDestinations(fields.destinations.value);
                if (!current.includes(share)) {
                    current.push(share);
                }
                fields.destinations.value = current.join("\n");
            });
            sharesBox.appendChild(button);
        }
        setStatus("Cliquez un dossier pour l'ajouter aux destinations.", "ok");
    } catch (err) {
        setStatus(
            `${err.message}\nVous pouvez saisir les chemins à la main.`,
            "ko"
        );
    }
}

/* ------------------------------------------------------------------ */
/* Journal                                                            */
/* ------------------------------------------------------------------ */

const COLONNES = [
    "Heure",
    "Résultat",
    "Durée",
    "Code",
    "Conn.",
    "Attente",
    "Destination",
    "Lien",
];

/** Heure locale à la seconde : le jour n'apparaît que s'il change. */
function heureCourte(t, precedent) {
    const d = new Date(t);
    const heure = d.toLocaleTimeString("fr-FR", { hour12: false });
    const memeJour =
        precedent && new Date(precedent).toDateString() === d.toDateString();
    return memeJour ? heure : `${d.toLocaleDateString("fr-FR")} ${heure}`;
}

function cellule(ligne, texte, classe = "") {
    const td = document.createElement("td");
    td.textContent = texte;
    if (classe) {
        td.className = classe;
    }
    ligne.appendChild(td);
    return td;
}

async function renderLog() {
    const entries = await synoLogRead();
    logBox.textContent = "";

    if (entries.length === 0) {
        const vide = document.createElement("p");
        vide.className = "empty";
        vide.textContent =
            "Aucun envoi enregistré. Le journal se remplit au fur et à " +
            "mesure des envois.";
        logBox.appendChild(vide);
        return;
    }

    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const entete = document.createElement("tr");
    for (const titre of COLONNES) {
        const th = document.createElement("th");
        th.textContent = titre;
        entete.appendChild(th);
    }
    thead.appendChild(entete);

    const tbody = document.createElement("tbody");
    let precedent = null;
    for (const e of entries) {
        const ligne = document.createElement("tr");
        ligne.className = e.ok ? "ok" : "ko";
        cellule(ligne, heureCourte(e.t, precedent), "when");
        cellule(ligne, e.ok ? "OK" : "échec", "issue");
        cellule(ligne, `${e.ms} ms`, "num");
        cellule(ligne, e.code === null ? "" : String(e.code), "num");
        cellule(ligne, e.logins ? String(e.logins) : "", "num");
        cellule(ligne, e.loginMs ? `${e.loginMs} ms` : "", "num");
        cellule(ligne, e.destination || "(défaut)");
        const lien = cellule(ligne, e.url, "link");
        if (e.message) {
            lien.title = e.message;
            const detail = document.createElement("div");
            detail.textContent = e.message;
            lien.appendChild(detail);
        }
        tbody.appendChild(ligne);
        precedent = e.t;
    }

    table.append(thead, tbody);
    logBox.appendChild(table);
}

function setLogStatus(message, kind = "") {
    logStatus.textContent = message;
    logStatus.className = `status ${kind}`;
}

async function onLogCopy() {
    const entries = await synoLogRead();
    if (entries.length === 0) {
        setLogStatus("Rien à copier.", "ko");
        return;
    }
    const settings = await synoLoadSettings();
    try {
        await navigator.clipboard.writeText(synoLogAsText(entries, settings));
        setLogStatus(`${entries.length} entrée(s) copiée(s).`, "ok");
    } catch (err) {
        setLogStatus(`Copie refusée par Firefox : ${err.message}`, "ko");
    }
}

async function onLogClear() {
    await synoLogClear();
    await renderLog();
    setLogStatus("Journal vidé.", "ok");
}

document.getElementById("log-refresh").addEventListener("click", async () => {
    await renderLog();
    setLogStatus("");
});
document.getElementById("log-copy").addEventListener("click", onLogCopy);
document.getElementById("log-clear").addEventListener("click", onLogClear);

// La page reste ouverte pendant les envois : le journal se met à jour seul.
browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.log) {
        renderLog();
    }
});

document.getElementById("save").addEventListener("click", onSave);
document.getElementById("test").addEventListener("click", onTest);
document.getElementById("load-shares").addEventListener("click", onLoadShares);
restore();
renderLog();

"""Observe si Firefox garde la page d'événements de SynoDL en vie.

Firefox sans interface, profil neuf, WebDriver BiDi sans geckodriver, et un
faux DSM local qui tarde. On déclenche un envoi, on ferme la page qui l'a
demandé, on attend plus que le délai de mise en veille, puis on regarde si
l'envoi a laissé une trace.

    banc.py             tous les cas, l'un après l'autre
    banc.py 0 2         ces cas-là seulement

Un cas ne peut pas être interrogé en cours de route, cela réveillerait la page
que l'on observe. Pour aller plus vite, lancer un cas par copie du dépôt.
"""
import asyncio
import json
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import websockets

ICI = Path(__file__).resolve().parent
SOURCE = ICI.parent.parent
EXT = ICI / "ext"
PROFIL = ICI / "profil"
UUID = "a1b2c3d4-0000-4000-8000-5566778899aa"
# Lu dans le manifeste, jamais recopié : le README invite à changer cet
# identifiant pour son propre compte AMO, et un banc qui en garde un autre
# épinglerait l'UUID d'une extension qui n'est pas celle qu'il installe.
ADDON = json.loads((SOURCE / "manifest.json").read_text())[
    "browser_specific_settings"
]["gecko"]["id"]
FIREFOX = "/Applications/Firefox.app/Contents/MacOS/firefox"


def port_libre():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def prepare_extension(port_dsm):
    """Copie l'extension, avec deux retouches propres au banc."""
    if EXT.exists():
        shutil.rmtree(EXT)
    EXT.mkdir(parents=True)
    shutil.copy(SOURCE / "manifest.json", EXT)
    shutil.copytree(SOURCE / "src", EXT / "src")
    shutil.copytree(SOURCE / "icons", EXT / "icons")

    # 1. La permission d'hôte ne peut pas s'accorder sans geste de
    #    l'utilisateur dans un Firefox sans interface. Elle n'a rien à voir
    #    avec ce qu'on mesure.
    bg = EXT / "src/background.js"
    s = bg.read_text()
    avant = "if (!(await browser.permissions.contains({ origins }))) {"
    assert s.count(avant) == 1
    s = s.replace(avant, "if (false) {")

    # 2. Un compteur de démarrages : c'est lui qui dira si Firefox a
    #    déchargé la page entre deux moments.
    s += """
// --- banc : compter les démarrages de la page d'événements ---
(async () => {
    const { boots } = await browser.storage.local.get({ boots: 0 });
    await browser.storage.local.set({ boots: boots + 1 });
})();
"""
    bg.write_text(s)

    # 3. Un script de contenu sert de relais : BiDi refuse d'ouvrir une
    #    page moz-extension://, mais une page ordinaire fait l'affaire.
    shutil.copy(ICI / "relais.js", EXT / "src/relais.js")
    m = json.loads((EXT / "manifest.json").read_text())
    # Un motif de correspondance ne porte pas de port : « http://127.0.0.1/* »
    # couvre déjà tous les ports de cette adresse.
    m["content_scripts"] = [{
        "matches": ["http://127.0.0.1/*"],
        "js": ["src/relais.js"],
        "run_at": "document_idle",
    }]
    m["host_permissions"] = ["http://127.0.0.1/*"]
    (EXT / "manifest.json").write_text(json.dumps(m, indent=2))
    return port_dsm


def prepare_profil():
    if PROFIL.exists():
        shutil.rmtree(PROFIL)
    PROFIL.mkdir(parents=True)
    (PROFIL / "user.js").write_text(
        f'user_pref("extensions.webextensions.uuids", "{{\\"{ADDON}\\": \\"{UUID}\\"}}");\n'
        'user_pref("xpinstall.signatures.required", false);\n'
        'user_pref("browser.shell.checkDefaultBrowser", false);\n'
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n'
        'user_pref("app.update.auto", false);\n'
    )


class Bidi:
    def __init__(self, ws):
        self.ws, self.n = ws, 0

    async def envoie(self, methode, params):
        self.n += 1
        await self.ws.send(json.dumps({"id": self.n, "method": methode, "params": params}))
        while True:
            msg = json.loads(await self.ws.recv())
            if msg.get("id") != self.n:
                continue
            if "error" in msg:
                raise RuntimeError(f"{methode}: {msg['error']} {msg.get('message', '')}")
            return msg.get("result", {})


async def evalue(bidi, contexte, code):
    r = await bidi.envoie("script.evaluate", {
        "expression": f"(async () => {{ {code} }})()",
        "target": {"context": contexte},
        "awaitPromise": True,
        "userActivation": True,
    })
    if r.get("type") == "exception":
        raise RuntimeError(r["exceptionDetails"]["text"])
    return r.get("result", {}).get("value")


async def principal():
    port_dsm = port_libre()
    port_bidi = port_libre()
    prepare_extension(port_dsm)
    prepare_profil()
    (ICI / "delais.json").write_text(json.dumps({"login": 0, "create": 0}))

    dsm = subprocess.Popen([sys.executable, str(ICI / "faux_dsm.py"), str(port_dsm)])
    ff = subprocess.Popen(
        [FIREFOX, "--headless", "--no-remote", "-profile", str(PROFIL),
         "--remote-debugging-port", str(port_bidi), "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    await asyncio.sleep(6)

    try:
        async with websockets.connect(f"ws://127.0.0.1:{port_bidi}/session",
                                      max_size=None, open_timeout=30) as ws:
            bidi = Bidi(ws)
            await bidi.envoie("session.new", {"capabilities": {}})
            await bidi.envoie("webExtension.install", {
                "extensionData": {"type": "path", "path": str(EXT), "moz:permanent": False}})
            print("extension installée")

            page = f"http://127.0.0.1:{port_dsm}/"
            ctx = await ouvre(bidi, page)
            await demande(bidi, ctx, {"action": "reglages", "valeurs": {
                "protocol": "http", "host": "127.0.0.1", "port": port_dsm,
                "username": "banc", "password": "banc", "deviceId": "",
                "destinations": [], "feedback": "none", "notify": False,
                "log": [], "pending": [], "boots": 0,
            }})
            print(f"réglages posés, faux DSM sur le port {port_dsm}")
            await lance_les_cas(bidi, ctx, page, port_dsm)
    finally:
        ff.terminate()
        dsm.terminate()


async def ouvre(bidi, page):
    """Ouvre un onglet et attend que le relais soit en place."""
    ctx = (await bidi.envoie("browsingContext.create", {"type": "tab"}))["context"]
    await bidi.envoie("browsingContext.navigate",
                      {"context": ctx, "url": page, "wait": "complete"})
    for _ in range(100):
        if await evalue(bidi, ctx,
                        "return document.documentElement.hasAttribute('data-banc-pret');"):
            return ctx
        await asyncio.sleep(0.1)
    raise RuntimeError("le relais ne s'est pas installé")


async def demande(bidi, ctx, charge):
    """Passe une demande au script de contenu et attend sa réponse."""
    await evalue(bidi, ctx, f"""
        document.documentElement.removeAttribute('data-banc-reponse');
        document.documentElement.setAttribute('data-banc-demande',
            {json.dumps(json.dumps(charge))});
        return true;
    """)
    for _ in range(300):
        r = await evalue(bidi, ctx,
                         "return document.documentElement.getAttribute('data-banc-reponse');")
        if r:
            return json.loads(r)
        await asyncio.sleep(0.1)
    raise RuntimeError("le relais n'a pas répondu")


async def etat(bidi, ctx):
    return await demande(bidi, ctx, {"action": "etat"})


async def lance_les_cas(bidi, ctx, page, port_dsm):
    inactif = 35  # le délai de mise en veille annoncé est d'environ 30 s

    # (nom, retard de la connexion, retard de la création, réenregistrer les
    # réglages pendant l'attente). 170 s de connexion tiennent dans les 180 s
    # par défaut. Le deuxième cas fait ce que fait « Tester la connexion » :
    # réenregistrer les mêmes identifiants alors qu'un envoi attend sa session.
    cas = (("connexion de 170 s", 170, 0, False),
           ("connexion de 20 s, réglages réenregistrés", 20, 0, True),
           ("création de 10 s", 0, 10, False),
           ("création de 45 s", 0, 45, False))
    choisis = [int(a) for a in sys.argv[1:]] or range(len(cas))
    for nom, login, create, reenregistre in (cas[i] for i in choisis):
        if login:
            # Une session ouverte par un cas précédent sauterait la connexion.
            await demande(bidi, ctx, {"action": "reglages",
                                      "valeurs": {"password": f"banc-{login}"}})
        delai = login + create
        (ICI / "delais.json").write_text(json.dumps({"login": login, "create": create}))
        avant = await etat(bidi, ctx)

        # On lance l'envoi sans attendre, puis on ferme la page : c'est le
        # popup qu'on referme aussitôt après avoir cliqué.
        onglet = await ouvre(bidi, page)
        await demande(bidi, onglet, {"action": "envoi",
                                     "urls": [f"http://example.org/{nom.replace(' ', '-')}.iso"]})
        await asyncio.sleep(1)
        await bidi.envoie("browsingContext.close", {"context": onglet})
        if reenregistre:
            await asyncio.sleep(4)
            await demande(bidi, ctx, {"action": "reglages", "valeurs": {
                "protocol": "http", "host": "127.0.0.1", "port": port_dsm,
                "username": "banc", "password": f"banc-{login}"}})
        print(f"\n[{nom}] envoi lancé, page fermée ; j'attends {delai + inactif} s")

        t0 = time.time()
        await asyncio.sleep(delai + inactif)

        apres = await etat(bidi, ctx)
        neuf = apres["log"] - avant["log"]
        print(f"[{nom}] après {time.time() - t0:.0f} s :")
        print(f"    lignes de journal ajoutées : {neuf}")
        print(f"    démarrages de la page      : {avant['boots']} -> {apres['boots']}")
        if apres["dernier"]:
            d = apres["dernier"]
            print(f"    dernière ligne : ok={d['ok']} ms={d['ms']} « {d['message'][:60]} »")
        verdict = "l'envoi a laissé sa trace" if neuf else "AUCUNE TRACE : l'envoi s'est perdu"
        print(f"    => {verdict}")


asyncio.run(principal())

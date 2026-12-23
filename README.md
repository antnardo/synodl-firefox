# SynoDL — Firefox extension for Synology Download Station

Right-click a link in Firefox → the file starts downloading on the Synology
NAS, without going through the DSM interface or your computer.

Works with `http(s)`, `ftp`, `magnet` and `ed2k` links, on page links as well
as images, videos and audio, or on a URL simply selected in text.

---

## Requirements

- Firefox 142 or newer.
- Download Station installed and running on the NAS (DSM 7).
- A DSM account allowed to use Download Station.

The extension relies on these APIs, all of which a DSM 7 with Download Station
exposes:

```text
SYNO.API.Auth               entry.cgi
SYNO.DownloadStation.Task   DownloadStation/task.cgi
SYNO.DownloadStation2.Task  entry.cgi
SYNO.FileStation.List       entry.cgi   (optional, lists shared folders)
```

To check what your own NAS publishes, no credentials needed:

```bash
curl -sk "https://YOUR-NAS:5001/webapi/query.cgi?api=SYNO.API.Info\
&version=1&method=query&query=SYNO.DownloadStation.Task,SYNO.DownloadStation2.Task"
```

---

## Step 0 — trust the NAS certificate

**Do this before anything else, or nothing will work.**

DSM is served over HTTPS (port `5001` by default, often changed) with
Synology's factory self-signed certificate — `CN=synology.com`, issued by
`Synology Inc. CA`. Firefox rejects it by default, and an extension request
then fails silently: there is no warning page to click through.

So the exception has to be created once, by hand:

1. Open `https://YOUR-NAS:5001` in a Firefox tab, substituting your own
   address and port.
2. Click **Advanced…** then **Accept the Risk and Continue**.

The exception is stored in the Firefox profile and applies from then on to
every request the extension makes. It survives restarts.

> Cleaner alternative: install a valid certificate on the NAS — Let's Encrypt,
> either straight from DSM or through a reverse proxy — and point the extension
> at the matching domain name. Step 0 then becomes unnecessary.

---

## Installation

### From the release — the normal route

1. Download the `.xpi` from the [latest
   release](https://github.com/antnardo/synodl-firefox/releases/latest).
2. Drag it into a Firefox window and confirm the installation.

The archive attached to releases is signed by Mozilla, so the installation is
permanent on any Firefox edition, and from 1.2.0 onward Firefox picks up new
versions on its own (see [Updates](#updates)).

Then carry on with [configuration](#configuration).

#### Updates

A self-distributed add-on is signed by Mozilla but not hosted by it, so
Firefox's usual update check comes back empty. The manifest therefore carries
an `update_url` pointing at `updates.json`, a small file attached to every
release and reachable at a URL that always resolves to the newest one:

```text
https://github.com/antnardo/synodl-firefox/releases/latest/download/updates.json
```

Firefox fetches it periodically, compares the version it lists against the
installed one, and offers the `.xpi` it links to. A tampered file cannot push
arbitrary code: Firefox still requires the archive to carry a valid Mozilla
signature for this exact add-on ID, which only the owning AMO account can
obtain.

Versions up to 1.1.0 shipped without `update_url` and will never check for
anything — installing 1.2.0 or later by hand once is what starts the
mechanism.

### Temporary load — for development

The add-on loads without a signature, and disappears when Firefox restarts.

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on…**
3. Pick the `manifest.json` file in this folder.

This is also where the logs are read, through the **Inspect** button.

### Signing your own build — if you modify the code

Firefox Release and Beta editions refuse to permanently install an unsigned
extension, so a fork or a local change has to go through signing again. Two
routes are available.

**A. Mozilla signature, self-distributed** — free, the extension is not
published in the public catalogue and gets no human review. It needs a Mozilla
account, with two-factor authentication mandatory for add-on developers.

1. Build the archive:

   ```bash
   ./build.sh
   ```

2. On the addons.mozilla.org developer hub, choose **On your own**, and upload
   the resulting `dist/synodl-<version>.xpi`.
3. Download the signed `.xpi`, then drag it into a Firefox window.

Before uploading, **change the identifier** in `manifest.json`
(`browser_specific_settings.gecko.id`): the original one belongs to this
repository's AMO account and will be rejected. Also bump `version` on every
upload, since AMO refuses the same number twice.

Validate the way AMO does, using the current linter — a pinned version carries
older compatibility data and lets warnings slip through:

```bash
npx web-ext@latest lint --source-dir=. --self-hosted \
  --ignore-files "dist/**" "build.sh" "tests/**"
```

**B. Disable signature enforcement** — only possible on Firefox Developer
Edition, Nightly or ESR: in `about:config`, set
`xpinstall.signatures.required` to `false`. No effect on the Release edition.

### Releasing

Publishing is handled by [a GitHub Actions
workflow](.github/workflows/release.yml): pushing a tag validates the package,
has Mozilla sign it, and attaches the signed `.xpi` to a GitHub release.

```bash
git tag -s v1.2.0 -m "SynoDL 1.2.0"
git push --follow-tags
```

The tag must match `version` in `manifest.json`, or the run stops before
anything is published — as it does if the credentials below are missing, or if
the package fails validation. Nothing reaches AMO until all three checks pass.

#### AMO API credentials

The workflow uploads to AMO on your behalf, which takes an API key pair issued
by Mozilla. Generate one at **Manage API Keys** in the developer hub
(`addons.mozilla.org/developers/addon/api/key/`), signed in as the account
that owns the add-on. The page gives you two values:

| Field on the AMO page | Repository secret | Shape |
| --- | --- | --- |
| JWT issuer | `AMO_JWT_ISSUER` | `user:18294746:492` |
| JWT secret | `AMO_JWT_SECRET` | 64 hexadecimal characters |

**The JWT secret is displayed once, when you generate it**, and cannot be read
back afterwards. Copy it into a password manager straight away. Losing it is
not serious — revoke the pair and generate another — but the old one stops
working the moment you do.

Treat it as a credential: it carries the right to publish versions of your
add-ons. Store it in the repository, never in the working tree:

```bash
gh secret set AMO_JWT_ISSUER
gh secret set AMO_JWT_SECRET
```

Both commands prompt for the value with the input hidden, so the secrets reach
GitHub without passing through the shell history. Check the result with
`gh secret list` — it prints the names and dates, never the values, which
GitHub itself cannot show again either.

---

## Configuration

Extension settings (`about:addons` → SynoDL → Preferences):

| Field | Example |
| --- | --- |
| Protocol | `https` |
| Address | `192.168.1.20`, or the NAS hostname |
| Port | `5001`, or whichever DSM port you set |
| Username / password | a dedicated DSM account (see below) |
| 2FA code | only if the account requires it, once |
| Destinations | one path per line, e.g. `video/Films` |
| Confirmation | in-page banner, system notification, or none |
| Waits | seconds allowed to sign in, and to create a task |
| Log | the last 300 sends, with the code DSM returned |
| Failures | banner stays until dismissed, count badged on the toolbar |

The **List shared folders** button queries File Station and offers the shares
in one click. **Test connection** exercises the whole chain and reports the
Download Station version along with its default destination.

On save, Firefox asks permission to contact the host you entered. That is
expected: the extension cannot know the NAS address in advance, so it requests
no host permission at install time.

> The extension interface is currently French-only. This README is the English
> reference for what each control does.

### Destinations

Paths are relative to the root of the shares, with no leading slash
(`video/Films`, not `/volume1/video/Films`). The first one in the list is the
one offered at the top of the menu.

- No destination: a single context-menu entry, and the NAS files the download
  under Download Station's own default destination.
- One destination: a single entry, using it.
- Several destinations: a submenu, ending with the NAS default folder.

### Two-factor authentication

If the DSM account enforces a 2FA code, enter one once in the settings: the
extension then asks DSM for a device token (`enable_device_token`) and keeps
it. Later logins no longer need a code.

---

## Usage

- **Right-click a link** → *Send to Download Station* (with the destination
  submenu when there is more than one).
- **Right-click a selected URL** → same thing, the URL is extracted from the
  text.
- **Toolbar button** → paste several links at once, one per line, or pull in
  the current tab's URL.

A banner slides in at the top right of the page the moment you click,
showing a spinner while the request is in flight, then turning green on
success or red with the reason DSM returned. A success closes on its own
after a few seconds. **A failure does not**: it stays until you dismiss it,
by clicking the card or its cross. Nine seconds was long enough to miss, and
a send believed to have gone through when it did not is the one thing this
feedback exists to prevent.

Its close cross does more than dismiss it: while the spinner is still turning,
the cross **cancels the send**, aborting the request in flight and every link
still queued behind it. Nothing further is reported, since you are the one who
called it off. Once the banner has turned green or red the send is over, and
the cross merely closes the card.

A request that gets no answer gives up rather than hanging, and the banner
then says which side went quiet. Two deadlines apply, because two very
different waits hide behind one spinner:

| Request | Deadline | What exceeding it means |
| --- | --- | --- |
| Login | 180 s, with a notice after 15 s | the NAS never opened the session |
| Version, shared folders | 15 s | the NAS is not answering |
| Creating a task | 120 s | Download Station is still resolving the link |

Those are the defaults, and two of them are settings, under **Attente**: the
time allowed for signing in and the time allowed to create a task, each from
30 to 290 seconds. A change applies from the next send. The ceiling sits just
under Firefox's own, which drops a request left unanswered for 300 seconds.

Signing in is the one thing DSM can leave hanging while it answers everything
else. The NAS this was studied on usually opens a session in about three
seconds, but it regularly held logins back, for 16 to 158 seconds across the
seven cases on record, while it went on answering other requests. Its
connection log shows what became of them: every login had arrived, and all of
those waiting were accepted within the same few seconds, including the ones
the extension had already given up on. What makes DSM hold them is not
established. The NAS was busy each time, but it was sometimes just as busy
when a login went straight through.

So a login is sent **once** and left open. Sending a second one gains nothing,
since both come out of the queue together, and it leaves a session behind that
nobody uses. That is most likely why a connection test seemed to unblock
things: it joined the same queue and came out with the rest.

The wait is not silent. After fifteen seconds the banner says that the NAS is
slow to open the session and that the send is waiting, and its cross gives up
at any point. A long allowance costs little when the NAS is switched off: the
connection itself fails after about 75 seconds, whatever the setting.

Creating a task is slow for a reason that has nothing to do with the NAS:
Download Station answers only once it has resolved the link, fetching the
source's HTTP headers for a file, or reaching trackers and the DHT for a
magnet. A source that drags out holds the answer back, and no deadline on the
Synology side bounds that. Hence the wide allowance, and hence a plain message
rather than one blaming the NAS. A task whose creation times out may well have
been created anyway, since aborting the request does not stop the work already
under way on the NAS, so the message says to check in Download Station.

Only an unreachable NAS stops a batch of links. A slow creation does not: the
next link's source may answer at once. The links dropped that way are not
lost — they go to the failure list below, ready to be sent again in one
click.

### The log

The banner is gone in seconds, which is no help when the failures are
intermittent. The settings page therefore keeps the last 300 sends, newest
first, each with the time, how long it took, the destination, the link, and
the code DSM returned. **Copy** puts the whole thing on the clipboard as
text, and **Clear** empties it.

The DSM code is what separates failures that look identical on screen:

| Code | What it means |
| --- | --- |
| 107 | the session was taken over by another client on the same account |
| 401 | Download Station is at its maximum number of tasks |
| 402, 403 | the destination is denied, or does not exist |
| none, around 180 s | the NAS never opened the session |
| none, around 120 s | Download Station could not resolve the link in time |

The **conn.** column counts the DSM logins a single send needed. A zero is
the normal case, the session being reused. Repeated ones mean the session
keeps being invalidated, which points at the same account being used
elsewhere: give the extension a DSM account of its own.

The **attente** column is the time spent waiting for that session, separate
from the total. A long wait there points at DSM holding the login back; a long
total with little waiting points at Download Station resolving the link.

#### Staying awake

The background page is an *event page*: Firefox unloads it after about thirty
seconds with nothing to do. A task creation is allowed 120 seconds, because
Download Station answers only once it has resolved the link. Those two facts
collide, and measurement settled it — a 45-second send, popup closed, was
simply lost. While any send is in flight the extension therefore calls a
cheap extension API every 20 seconds, which resets the idle timer; the moment
the last send finishes it stops, and the page is free to sleep.

#### Why those columns should read zero

Both columns should normally read zero, because the session is kept. That is
less obvious than it sounds: the background page is an *event page*, which
Firefox unloads after about thirty seconds of inactivity, taking any variable
with it. Sends more than a minute apart were therefore each signing in afresh
— multiplying the one operation that fails. The SID now lives in
`storage.session`, which survives the unload and stays in memory, never
touching disk. Two sends started together share one login as well, rather
than racing DSM with two.

No credential is ever written to the log: not the password, not the account
name. Links are kept, truncated past 180 characters.

### The failure list

A banner lives in a page, so it dies with it: closing the tab or following a
link takes the failure with it. Failed sends are therefore kept, and the
toolbar button carries a red count of them.

Opening the popup lists them, newest first, each with the time it failed, the
link, and why. **Retry** sends it again, to the destination it was originally
meant for; **Remove** forgets it without sending. A retry that succeeds takes
the row off the list, and a retry that fails again updates the row in place
rather than stacking a second one. The work runs in the background page, so
closing the popup does not interrupt it, and a second click while one is in
flight is refused rather than sending twice.

The list keeps the whole link, unlike the log, which truncates: a magnet cut
at 180 characters would be worthless to send again. It holds the 50 most
recent failures.

One row carries a warning: a task whose *creation* timed out may have been
created on the NAS anyway. The list says so, because retrying it is how you
end up downloading the same film twice. Check Download Station first.

A send you called off yourself with the banner's cross is not a failure and
never joins the list.

Where Firefox forbids script injection — `about:` tabs, the built-in PDF
viewer, addons.mozilla.org — the banner cannot be drawn and the extension
falls back to a system notification on its own. The **Confirmation** setting
switches to notifications everywhere, or turns success reports off entirely;
failures are always reported either way.

---

## Security

The DSM password is stored **in clear text** in the extension's local storage,
inside the Firefox profile. That is the limit of the approach: an extension
has no encrypted vault at its disposal.

The practical consequence: create a **dedicated user** in DSM, in a group that
can reach nothing but Download Station and can write only to the destination
folders. No administrator account, no account reused elsewhere.

The extension requests no host permission at install time; it asks only for
the NAS you entered, at the moment you save the settings. No data leaves the
local network.

---

## How it works

| Aspect | Choice |
| --- | --- |
| Manifest | v3, event background page (`background.scripts`) |
| Authentication | `SYNO.API.Auth` v7, `format=sid`, over POST |
| Session | SID passed as the `_sid` parameter, `credentials: "omit"` |
| Task creation | `SYNO.DownloadStation.Task` v1 `create` |
| Fallback | `SYNO.DownloadStation2.Task` v2 when the v1 API is absent |
| Folders | `SYNO.FileStation.List` v2 `list_share` |
| Banner | `scripting.executeScript` into the active tab, shadow DOM |
| Timeouts | `AbortSignal.timeout`, 15 s per API call |
| Waits | `loginTimeout`, `createTimeout` in `storage.local`, seconds |
| Slow login | sent once, never replayed, notice after 15 s |
| Session | SID in `storage.session`, shared in-flight login |
| Stale session | 106, 107, 119, and a 105 on a cached SID, all replayed |
| Staying awake | `runtime.getPlatformInfo` every 20 s during a send |
| Log | a 300-entry ring buffer in `storage.local`, under `log` |
| Failure list | 50 entries under `pending`, counted on `action.setBadgeText` |
| Cancelling | `AbortSignal.any`, driven by a `cancel` message from the banner |

A few points that explain the code:

- Requests carry no cookie (`credentials: "omit"`) and authenticate through
  `_sid` alone. DSM then does not apply its CSRF protection, which spares us
  having to handle a `SynoToken`.
- The password travels in a POST body, never in a URL.
- The NAS declares `SYNO.DownloadStation2.Task` as `requestFormat: JSON`:
  every parameter value must be JSON, so strings carry their quotes
  (`type="url"`, not `type=url`). That is the classic trap with this API, and
  the reason the fallback is written separately.
- WebExtension match patterns ignore ports: for a NAS at
  `https://192.168.1.20:5001`, the extension requests
  `https://192.168.1.20/*`, without the port.
- An expired session (DSM codes 106, 107, 119) triggers a reconnection and one
  single retry.
- Every request carries `AbortSignal.any([timeout, caller])`, so the deadline
  and the banner's cancel cross abort it through the same path. Without a
  deadline an unreachable NAS would leave `fetch` waiting on Firefox's own
  connection timeout — over a minute with nothing on screen.
- The two deadlines are not a detail. One deadline for everything, set short
  enough to catch a dead NAS, turns every slow-to-resolve link into a reported
  failure, which is exactly the false alarm this split removes. The login
  doubles as the reachability probe: it talks only to DSM, so when it answers,
  the NAS is demonstrably there and a later wait belongs to the link.
- The banner's cross reaches the background script by `runtime.sendMessage`,
  which is what the injected function uses to name the send it wants stopped.
  Failures the extension gave up on still get reported; a cancel the user
  asked for stays silent.
- The failure count is stored, not merely held in memory. An MV3 background
  page is an event page: Firefox unloads it between sends, which would take a
  counter kept in a variable with it. The badge is repainted from storage
  whenever the page wakes.
- A send the user cancelled is not counted as a failure, and raises no badge.
  The check for it precedes the count, in the same place that already
  suppresses the closing banner.
- The banner lives in a shadow root, and the critical display properties of
  its host element are set inline with `!important` — otherwise a page rule
  targeting the host's id could hide it outright.
- Injecting into the active tab needs no broad host permission: clicking a
  context-menu entry grants `activeTab` for that tab, which is what
  `scripting.executeScript` runs on.

### Layout

```text
synodl/
├── manifest.json
├── build.sh              Packages the .xpi
├── icons/
│   ├── icon.svg          Source, not shipped in the package
│   └── icon-{48,96,128}.png
├── src/
│   ├── syno.js           DSM API client (auth, tasks, shares)
│   ├── background.js     Context menu, sending, notifications
│   ├── options.html/.js  Settings and log
│   ├── popup.html/.js    Manual sending from the toolbar
│   └── style.css         Light and dark themes
└── tests/
    ├── run.sh            Runs every Node suite
    ├── test-*.mjs        The suites themselves
    └── firefox/          The event-page bench, needs a real Firefox
```

None of `tests/` is shipped: `build.sh` names `manifest.json`, `src` and
`icons`, and nothing else.

### Tests

```bash
./tests/run.sh
```

Eight suites, a few seconds, no Firefox, no network and no NAS. Each loads
`src/syno.js` and `src/background.js` into a `vm` context and hands them a
fake `browser` and a fake `fetch`, so they exercise the real code — sending,
cancelling, the log, the failure list, session reuse, timeouts and replays —
against a NAS that answers however the test needs it to.

What they cannot do is tell you whether Firefox keeps the background page
alive, because they have no Firefox. That is what `tests/firefox/banc.py` is
for: it drives a headless Firefox over WebDriver BiDi against a local server
standing in for DSM, told how long to stall, and watches whether a long send
survives the popup being closed. It needs `websockets`, a Firefox at the path
named at the top of the file, and a few minutes.

```bash
python3 tests/firefox/banc.py
```

It is the only test that found the bug it was written for, and it is worth
replaying before any release that touches the long waits.

Regenerate the icons after editing the SVG:

```bash
cd icons
for s in 48 96 128; do
    rsvg-convert -w "$s" -h "$s" icon.svg -o "icon-$s.png"
done
```

---

## Troubleshooting

- **The NAS did not open a session in 180 s** — it received the login, or may
  have, and never answered. A very busy NAS does this. Raise the login wait
  under **Attente** if it keeps happening. A NAS that is powered down, or a
  wrong address, usually fails sooner and is reported as unreachable.
- **Download Station did not answer in 120 s** — not a NAS problem. The link's
  source is not responding, so Download Station cannot resolve it. Check in
  Download Station before sending again: the task is often there already.
- **Wrong username or password** — incorrect DSM account.
- **Two-factor authentication required** — enter a 2FA code once in the
  settings.
- **IP address blocked by the NAS** — DSM auto-block after repeated failures,
  cleared under Control Panel › Security › Account.
- **Account lacks Download Station rights** — add the account to the allowed
  group in DSM.
- **Destination folder does not exist** — misspelled path, or a stray leading
  slash.
- **Destination denied** — the account cannot write to that folder.
- **API missing from the NAS** — Download Station not installed, or stopped.

The extension logs show up in `about:debugging` → **Inspect** next to SynoDL.

---

## Status

Version 1.6.0 is the current version, distributed through the
[releases](https://github.com/antnardo/synodl-firefox/releases) as
`synodl-1.6.0.xpi`, next to the `updates.json` that installed copies read.

It fixes the first send of the day failing until a connection test was run.
DSM was holding the login back, then accepting it after the extension had
given up; [Usage](#usage) says what its connection log shows. The
login is now sent once and left open for up to 180 seconds instead of being
abandoned at 15 and replayed. That wait and the one for creating a task are
settings, so changing them no longer takes a release. Running a connection
test while a send is waiting no longer makes that send fail, and the log shows
how long each send waited for its session.

Version 1.5.1 repaired something 1.5.0 introduced. Keeping the SID in `storage.session`
meant it now outlived the background page, and so survived the night — and
a NAS that hibernates until morning forgets the session without being asked.
Presented with a SID from a session it no longer knows, DSM answers 105,
which is also its code for an account that lacks rights on Download Station,
and that was the message the user got: two mornings running, a wrong
accusation, cleared only by opening the settings and testing the connection,
whose one relevant effect is to throw the cached SID away. The 105 is now
replayed when the SID came from the cache, since a real rights problem will
refuse the fresh login just the same and a forgotten session will not. Three
tests hold it: the morning send succeeds after one reconnection, two 105s in
a row still report a rights problem, and a 105 on a login made seconds ago
is never replayed.

Version 1.5.0 answered a failure that 1.4.0's own log finally explained, in
two layers.
The deadline on the DSM login was too tight for a busy NAS, so a healthy NAS
was being called unreachable; a login that times out is now played once more,
more patiently, the banner says so while it happens, and the message no
longer asserts what it cannot know. Underneath that, the extension was
signing in far more often than it needed to, because the background page is
unloaded when idle and took the session with it — the SID now survives in
`storage.session`, and concurrent sends share one login instead of opening
two. Failed sends are listed in the popup with a button to send them again,
keeping the whole link so a magnet survives the trip.

The package passes AMO validation with no errors and no warnings. What it has
*not* had is a run against a real NAS: unlike 1.3.0, this version has been
exercised only against a simulated DSM, because reproducing a slow login
means repeatedly failing to sign in, and DSM blocks an address that does
that. The chain it changes — login, waiting, session reuse — is therefore
covered by tests and not by a DS920+.

That gap was closed for the one thing that could not be settled by argument.
A headless Firefox driven over WebDriver BiDi, with a local server standing
in for DSM and told how long to stall, was used to watch what happens to a
long send once the popup is closed. A create answering after 10 s came
through; one answering after 45 s did not — the background page had been
unloaded, and the send was gone with no line in the log, nothing in the
failure list, and a banner left spinning. Exactly the case the 120-second
allowance exists for. With the heartbeat below, the same 45-second create
completes, and so does one of 100 seconds. A login held for 170 seconds comes
through as well, and so does a send whose settings are saved again, unchanged,
while it waits for its session.

---

## License

MIT — see [LICENSE](LICENSE).

SynoDL is an independent project, unaffiliated with Synology Inc. "Synology"
and "Download Station" are trademarks of their respective owners.

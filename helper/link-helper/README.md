# Light Maestro Link Helper

Programme autonome qui rejoint une **session Ableton Link** et publie son
état sur une socket TCP locale (`127.0.0.1:20801`), sous forme de lignes
JSON (~50 Hz).

C'est le pont qui permet à Light Maestro de se synchroniser avec **rekordbox**,
**Engine DJ** et **Serato DJ** — trois logiciels qui supportent Ableton Link
officiellement mais n'envoient **aucun MIDI Clock**.

## Pourquoi un programme séparé ?

Le SDK Ableton Link officiel est distribué sous **GPL-2.0-or-later**. Son
README précise : *« If you would like to incorporate Link into a proprietary
software application, please contact link-devs@ableton.com »*.

Intégrer ce SDK dans Light Maestro rendrait donc Light Maestro copyleft. La
solution retenue : ce helper est un **programme distinct**, sous GPL-3.0, dont
le code source est publié avec l'application. Light Maestro reste
propriétaire : les deux programmes ne partagent aucun code et ne communiquent
que par un protocole local documenté (lignes JSON sur le loopback).

## Contenu

| Chemin | Rôle | Licence |
|---|---|---|
| `src/link_helper.cpp` | le helper (C++17, Winsock) | GPL-3.0-or-later |
| `vendor/ableton-link-sdk/` | SDK Ableton Link officiel 4.1.1 (en-têtes) | GPL-2.0-or-later |
| `vendor/asio-standalone/` | Asio standalone (sous-module du SDK, commit `8806a680`) | BSL-1.0 |

## Compilation

```powershell
npm run build:link-helper
```

ou directement :

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-link-helper.ps1
```

Prérequis : **Visual Studio Build Tools** (C++), Python, node-gyp (fourni avec
npm). Le binaire est lié statiquement (`/MT`) : il ne dépend d'aucun runtime
Visual C++ sur la machine cible.

Sortie : `resources/link-helper/link-helper.exe` (~435 Ko).

Macros utilisées (imposées par le SDK, voir son README « Other Build Systems ») :

```
LINK_PLATFORM_WINDOWS=1   INCL_EXTRA_HTON_FUNCTIONS=1   _WIN32_WINNT=0x0601
ASIO_STANDALONE=1         ASIO_NO_TYPEID=1              ASIO_VERSION_NAMESPACE=lm_link_asio
```

## Utilisation

```powershell
resources\link-helper\link-helper.exe --port 20801 --verbose
```

Le client (Light Maestro) se connecte en TCP et lit les lignes JSON.

### Mode « tempo master » (tests)

```powershell
resources\link-helper\link-helper.exe --port 20802 --set-tempo 128 --set-playing 1
```

Cette instance impose 128 BPM et le transport « playing » dans la session
Link : une seconde instance voit alors `bpm=128`, `playing=true`, `peers=1`.
C'est ce mode qui permet de valider la chaîne complète sans logiciel DJ
installé.

## Notes techniques

- **Phase** : `phaseAtTime(t, quantum=1)` donne la phase dans la **noire**
  (0..1) — c'est la valeur qui verrouille le rig. `barPhase` utilise le
  quantum 4 (phase dans la mesure, normalisée 0..1).
- **Transport** : certains logiciels DJ activent la session Link mais ne
  publient pas l'état start/stop. Dans ce cas `isPlaying()` reste bloqué à
  `false` et on ne peut pas distinguer une pause d'un arrêt. Le helper est
  alors optimiste (`playing=true` dès qu'un pair est connecté) tant qu'aucun
  état « playing » n'a été observé ; dès qu'on en voit un, il suit l'état Link.
- La **timeline Link avance même à l'arrêt** (documenté par le SDK) : on ne
  peut donc pas déduire la lecture du mouvement de la phase.

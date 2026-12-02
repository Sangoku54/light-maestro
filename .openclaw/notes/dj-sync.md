# Synchronisation avec un logiciel DJ (Lot 1 — MIDI Clock / Lot 3 — Ableton Link)

Objectif : allowir à un logiciel DJ tiers (Traktor, rekordbox, VirtualDJ,
Mixxx, Serato/Engine DJ, Ableton Live…) dePiloter le tempo **et la phase**
du rig Light Maestro, pour que les lumières tombent sur le beat.

Deux voies de synchronisation coexistent :

- **Lot 1 — MIDI Clock** : le logiciel DJ envoie du MIDI Clock (24 pulses par
  noire) à LM via un port MIDI. Rapide à mettre en place (aucun composant
  supplémentaire), mais réservé aux logiciels qui produisent du MIDI Clock.
- **Lot 3 — Ableton Link** : le logiciel DJ publie une **session Link**
  (UDP multicast) ; le pont `link-helper` (programme GPL séparé) la rejoint et
  relaie tempo + phase à LM en TCP local. C'est la voie qui débloque
  **rekordbox**, **Engine DJ** et **Serato DJ**, qui n'envoient aucun MIDI
  Clock.

## Ce qui est livré (Lot 1 — commit `232d6a1`)

| Brique | Fichier | Rôle |
|---|---|---|
| Parse MIDI Clock + **phase** | `electron/midi/manager.ts` | 24 pulses `0xF8` = 1 noire → phase 0..1 dans la noire ; reset sur START/CONTINUE/STOP |
| Forward IPC | `electron/main.ts`, `electron/preload.ts` | `midi:clock` = `{ bpm, running, phase }` |
| Horloge maître | `src/stores/clockStore.ts` | compteur CONTINU de temps (`totalBeats`) + recalage de phase + multiplicateur ½/×1/×2 |
| Branchement renderer | `src/hooks/midi-trigger.ts` | `clockFromMidiClock(bpm, running, phase)` |
| Chaser **verrouillé** | `src/engine/midi-actions.ts` | steps quantifiés en temps, démarrage sur une frontière de temps |
| Autoloop ancré | `src/hooks/use-autoloop-engine.ts` | bars/beats sur l'horloge maître (temps mural en repli si l'horloge est en pause) |
| UI | `src/components/MasterClockBar.tsx` | source réelle, tempo effectif, ½/×1/×2, LED de temps, badge « verrouillé / pause DJ » |

## Modèle de phase (le cœur du Lot 1)

1. Le **main** compte les pulses `0xF8` depuis le dernier START/CONTINUE.
   Pulse n°1 = phase 0, pulse n°24 = phase 23/24. Émission throttlée à 4 Hz.
2. Le **renderer** aligne son compteur continu `totalBeats` sur la phase
   reçue, avec une correction **minimale** (± 1/2 temps) : le comptage des
   temps et des mesures ne saute jamais.
3. Le chaser **verrouillé** (uniquement quand `source ∈ {midi, link}` ET
   `externalRunning`) quantifie chaque step en temps :
   une durée authoring de 2000 ms (= 4 temps à 120 BPM) devient 4 temps
   au tempo reçu (1875 ms à 128 BPM), et le step démarre sur la prochaine
   frontière de temps.
4. **Sans horloge externe**, le moteur historique (timers par chaser) est
   strictement inchangé : aucun comportement existant n'est modifié.

## Deux bugs corrigés au passage

- **Le bouton Link tuait la sync MIDI.** `clockFromMidiClock` faisait
  `if (s.linkEnabled) return;` alors qu'aucun moteur Link n'existe
  (`window.lightMaestro.link` absent du preload) → cliquer « Link »
  silencieusement le MIDI Clock. Corrigé : `linkActive` (un moteur Link qui
  tourne réellement) est le seul cas qui prend la priorité, et le bouton
  Link est désactivé + explicite (« indisponible »).
- **La pause du DJ figeait le show.** `clockFromMidiClock` forçait
  `isPlaying = running` → `STOP` MIDI arrêtait l'horloge interne et les
  lumières restaient figées au milieu d'un fondu. Corrigé : le transport
  externe (`externalRunning`) est séparé de l'horloge interne (`isPlaying`).

## Multiplicateur de tempo

`tempo effectif = base × multiplicateur` (½ / ×1 / ×2), comme le partage de
tempo de DMXDesktop. Le tempo **base** reste borné à 20..300, le tempo
**effectif** à 10..600 : sinon ×2 sur 174 BPM serait tronqué à 300 et le rig
ne tournerait pas au double du tempo du DJ.

## Compatibilité (état vérifié — sources officielles)

| Logiciel | MIDI Clock | Ableton Link | Sync possible **aujourd'hui** |
|---|---|---|---|
| Traktor | oui (instable/jittery) | oui | **oui** (MIDI Clock) |
| VirtualDJ | oui (clic droit → MIDI Clock Output) | oui | **oui** (MIDI Clock) |
| Mixxx | oui | oui | **oui** (MIDI Clock) |
| Ableton Live / FL / Bitwig | oui | oui | **oui** (MIDI Clock) |
| **rekordbox 6/7** | **non** (feature request ouverte depuis 2014) | **oui, officiel** (FAQ rekordbox : bouton `[LINK]` dans la section globale) | **oui** (Ableton Link, via le pont `link-helper`) |
| **Engine DJ** | non | **oui, officiel** (support.enginedj.com) | **oui** (idem) |
| **Serato DJ** | **non** (seuls du matériel certifié peut en générer, à partir du BPM que Serato lui envoie) | oui (intégration annoncée par Ableton en 2016) | **oui** (idem) |

Sources :
- rekordbox FAQ « Ableton Link » : « Turn on the [LINK] button in the global
  section to enable Ableton Link » (le sous-écran LINK s'affiche via clic droit
  sur le bouton `[LINK]`).
- Engine DJ : article officiel « How to Set up and Sync Engine DJ Tempo with
  Ableton Link ».
- Serato : Ableton a annoncé l'intégration Link pour Serato DJ (2016) ; Serato
  n'a **pas** de MIDI Clock (cf. DJ TechTools).

⚠️ rekordbox a aussi son propre **mode LIGHTING** (rekordbox 6.5+/7, guide
officiel) : rekordbox pilote alors le DMX lui-même (variateur, strob, couleur,
PAN/TILT). C'est une alternative à LM, pas une source de temps pour LM.

## Lot 3 — client Ableton Link (livré : pont `link-helper`)

**Architecture retenue : un programme SÉPARÉ, pas un binding npm.**

Le SDK Ableton Link officiel est **GPL-2.0-or-later**. Son README précise :
« If you would like to incorporate Link into a proprietary software
application, please contact link-devs@ableton.com ». L'intégrer dans Light
Maestro (application propriétaire) le rendrait copyleft.

Étude de marché (bindings npm) :
- `@ktamas77/abletonlink` → **GPL-3.0** ;
- `abletonlink` 0.2.0-beta.0 → MIT *sur le binding*, mais le **SDK embarqué est
  GPL** ;
- `aalink` → GPL-3.0 ;
- aucun binding permissif n'existe ; le protocole filaire n'est pas documenté
  publiquement (le PDF du SDK n'est qu'un guide de marque).

→ **Aucun binding npm n'est utilisable dans du code propriétaire.** D'où le
pont :

```
logiciel DJ ──UDP multicast──> session Ableton Link
                                  │
                                  ▼
                    helper/link-helper/link-helper.exe   ← programme DISTINCT
                    (C++17, SDK Link 4.1.1, GPL-3.0-or-later)
                                  │
                                  ▼  TCP 127.0.0.1:20801, lignes JSON ~50 Hz
                    Light Maestro (propriétaire) ──IPC──> renderer
```

Aucun code partagé, aucun lien dynamique : LM reste propriétaire, le helper
est publié **avec sa source complète** (exigence GPL), y compris le SDK
vendorisé (`helper/link-helper/vendor/ableton-link-sdk/`, 4.1.1) et Asio
(sous-module épinglé `8806a680`, BSL-1.0).

### Protocole du pont (une ligne JSON par échantillon)

```json
{"bpm":128.0,"phase":0.25,"beat":42.75,"barPhase":0.5,
 "playing":true,"peers":1,"timestamp":1763900000000}
```

- `phase` = phase dans la **NOIRE** (0..1) → c'est elle qui verrouille le rig ;
- `barPhase` = phase dans la **mesure à 4 temps** (quantum 4) ;
- `peers` = nombre d'**autres** participants Link sur le réseau ;
- `timestamp` = `Date.now()` du sample → extrapolation côté renderer.

### Autorité de Link (règle non négociable)

**Sans pair sur le réseau, Link n'impose RIEN.** Seul, le helper Link impose
son tempo par défaut (120 BPM) : prendre ce tempo comme référence écraserait
le tempo choisi par l'utilisateur et tuerait la sync MIDI Clock. Donc :

- `peers === 0` → ni le tempo, ni la source, ni la phase ne sont touchés ;
- `peers > 0` → Link devient la source (`source = 'link'`), le tempo est
  appliqué, la phase est recalée, et les chasers déjà en cours sont
  re-verrouillés (`midiRelockRunningChasers`) au démarrage du transport.

Le bouton Link affiche le nombre de pairs (« 2 pairs » / « aucun DJ »).

### Transport : pourquoi `playing` est optimiste

Le SDK Link documente : « The timeline always advances … even if transport is
stopped ». On ne peut donc **pas** déduire le transport de la phase.

Certains logiciels DJ activent la session Link mais ne publient pas l'état
start/stop : `isPlaying()` reste alors bloqué à `false` et une pause est
indiscernable d'un arrêt. Règle retenue dans le helper :

```
playing = everPlaying ? state.isPlaying() : (peers > 0)
```

Optimiste tant qu'aucun état « playing » n'a été vu, puis on suit l'état Link.

### ⚠️ Phase de session : ce que Link ne garantit PAS

L'origine de session de Link est **arbitraire** : la position du sample 0
n'est pas alignée sur la mesure du logiciel DJ. Donc :

- ✅ la **phase dans la noire** est exploitable → verrouillage des lights ;
- ✅ le **tempo** est exploitable ;
- ❌ l'**alignement de mesure** (`barPhase`) n'est **pas** garanti — `barPhase`
  est publié pour information, mais n'est **pas** utilisé pour recaler les
  mesures locales du rig (recaler la mesure sur `barPhase` décalerait les
  autoloops de façon arbitraire).

Une note antérieure affirmait que Link transportait « la phase de session (le
contretemps) » : c'est **inexact**, l'origine de session n'est pas partagée
avec le DJ.

### Build du pont

```powershell
npm run build:link-helper          # non bloquant : avertissement si absent
npm run build:link-helper:strict   # bloquant (pipeline de release)
```

`scripts/build-link-helper.ps1` (MSVC via `vswhere`) compile avec les macros
imposées par le SDK :

```
LINK_PLATFORM_WINDOWS=1   INCL_EXTRA_HTON_FUNCTIONS=1   _WIN32_WINNT=0x0601
ASIO_STANDALONE=1         ASIO_NO_TYPEID=1              ASIO_VERSION_NAMESPACE=lm_link_asio
```

- `INCL_EXTRA_HTON_FUNCTIONS=1` est **indispensable** : sans lui,
  `winsock2.h` ne définit pas `htonll`, utilisé par
  `NetworkByteStreamSerializable.hpp` ;
- sortie : `resources/link-helper/link-helper.exe` (~435 Ko, lié statiquement
  `/MT`, aucune dépendance runtime).

### Validation sans logiciel DJ

Le helper se lance en mode « tempo master » : une 2ᵉ instance impose le tempo
et le transport de la session Link.

```powershell
resources\link-helper\link-helper.exe --port 20802 --set-tempo 128 --set-playing 1
```

L'instance principale voit alors `bpm=128`, `playing=true`, `peers=1` et la
phase suit celle du « DJ » — chaîne de découverte multicast validée de bout en
bout. (C'est ce mode qui a permis de valider le protocole sans rekordbox /
Serato / Engine DJ installés sur le poste de dev.)

## Contournement « ça marche aujourd'hui » (pont Link→MIDI, alternative)

Avant le pont `link-helper`, la solution était de faire produire du MIDI Clock
à la session Link via un pont tiers : **MAGDA** (magda.land), **Ableton Link
MIDI Clock** (github.com/bootsie123), **T1** (Torso Electronics, matériel),
plus **rkbx_link** / **rkbx_osc** (rekordbox → Link/OSC, lisent la mémoire du
processus — non supportés, cassables à chaque MAJ).

Avec le pont `link-helper` livré, ces solutions de contournement ne sont plus
nécessaires : LM consomme directement la session Link.

⚠️ Tap tempo (bouton `Tap` du bandeau Clock) : ça règle le BPM mais **la phase
n'est pas verrouillée** et, surtout, **les chasers ne suivent PAS le tempo**
(leurs durées restent celles de l'autorepreneurie — `clockDurationScale()` ne
dépend que de l'horloge externe). Seuls les **autoloops** suivent l'horloge
maître.


## Tests

`src/__tests__/master-clock-sync.test.ts` (24 tests) : phase externe,
correction minimale (pas de saut de mesure), multiplicateur (dont ×2 non
tronqué), régression du bouton Link, phase du `MidiManager` (0xF8 × 24),
quantification des steps, bascule libre → verrouillé (pas de double moteur),
re-verrouillage automatique d'un chaser déjà en cours, ancrage de l'autoloop.

`src/__tests__/link-sync.test.ts` (16 tests) : parsing du protocole du pont
(lignes JSON valides / rejetées), **extrapolation de phase** (l'échantillon
arrive en retard → on avance la phase du temps écoulé ; pas de mouvement si
le transport est arrêté ; jamais de recul), **autorité de Link** (`peers=0` →
le tempo manuel ET la source MIDI survivent), bascule de source
(Link > MIDI quand un pair est là), retour au manuel quand le pair disparaît,
multiplicateur appliqué au tempo Link, régression « bouton Link sans backend
ne casse pas la sync MIDI », re-verrouillage des chasers sur le transport Link.

Commande : `npm run check` (tsc ×3 + vitest).

## Procédure VirtualDJ (vérifiée sur le manuel officiel)

Manuel VirtualDJ → Settings → **Controllers** → section **MIDI CLOCK OUTPUT** :

> « VirtualDJ's Master Tempo can be sent to other applications such as
> Lighting or Digital Audio Workstations that accept a Midi Clock Input.
> **Right-click any connected controller in the device window to assign it as
> the Midi Clock Output.** Any defined Midi device can be used and will send
> VirtualDJ's current master tempo to the other application. »

Traduction opérationnelle :
1. Réglages → onglet **Controllers**.
2. **Clic droit** sur un périphérique MIDI dans la fenêtre des périphériques
   → **MIDI Clock Output** (l'icône de connexion du périphérique propose la
   même option : « reconnect / rescan / Midi Clock Output / Midi to VST »).
3. Choisir le port de destination → VirtualDJ y envoie son **tempo master**.

⚠️ **Le piège n°1 :** pour envoyer l'horloge à **un autre logiciel sur le même
PC**, il faut un **port MIDI virtuel** (loopMIDI, MIDI-OX, LoopBe). Sans ça,
VirtualDJ écrit sur la sortie MIDI **physique** d'un contrôleur, que LM ne peut
pas lire. (Source : forum VirtualDJ — « If you wish to send the signal to
other software then you'll also need a "virtual MIDI port" such as LoopBe » ;
DMXDesktop recommande aussi loopMIDI / MIDI-OX.)

Mode historique (VDJ 8) : valeur de registre `SendMidiClockTo` via le
« VDJ registry tool » ; la valeur `- all -` envoie l'horloge à tous les
périphériques MIDI. À garder en tête si le clic droit n'apparaît pas.

⚠️ **Le piège n°2 :** LM n'écoute que le **flux entrant**. Choisir un port
« Sortie seule » → LM refuse la connexion (« Échec de la connexion au
périphérique MIDI »). Il faut le port « Entrée » (ou « Entrée/Sortie »).

## Procédure Light Maestro (écrans vérifiés dans le code)

1. Onglet **Performance** (barre du haut) → carte **Mappage MIDI** → encart
   **Périphériques MIDI**.
2. Chaque port est listé avec son type (**Entrée** / **Sortie** /
   **Entrée/Sortie**) et un bouton **Connecter** (puis **Déconnecter**).
3. Connecter le port **Entrée** qui correspond à la sortie MIDI du logiciel DJ.
4. Vérification dans le bandeau **Clock** (haut de l'app, toujours visible) :
   - le badge de source passe de `manual` à **`midi`** ;
   - le BPM affiché = tempo master reçu ;
   - le libellé **« Verrouillé sur la phase du DJ »** apparaît ;
   - la LED de temps pulse sur le beat.
5. Les boutons **½ / ×1 / ×2** font tourner le rig à moitié ou au double du
   tempo reçu.
6. Un chaser lancé **avant** l'arrivée du clock se re-verrouille tout seul
   quand le DJ démarre (`midiRelockRunningChasers`) — il re-entre sur la
   prochaine frontière de temps.

Aucun réglage « activer l'horloge MIDI » n'existe dans LM : l'horloge est
écouteée en permanence sur le port connecté.

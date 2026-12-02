// Light Maestro Link Helper
// Copyright (C) 2026 Light Maestro
// SPDX-License-Identifier: GPL-3.0-or-later
//
// ---------------------------------------------------------------------------
// Programme AUTONOME (aucune dépendance à Electron ni à Node) qui rejoint une
// session Ableton Link et publie son état sur une socket TCP locale
// (127.0.0.1) sous forme de lignes JSON.
//
// POURQUOI UN PROGRAMME SÉPARÉ ?
//   Le SDK Ableton Link officiel est distribué sous GPL-2.0-or-later. Intégrer
//   ce SDK DANS Light Maestro rendrait Light Maestro copyleft. Ce helper est
//   donc un programme distinct, sous GPL-3.0-or-later, avec son code source
//   publié (voir ../README.md). Light Maestro reste propriétaire : les deux
//   programmes ne communiquent que par un protocole local documenté (lignes
//   JSON sur 127.0.0.1), sans lien ni partage de code.
//
// PROTOCOLE (une ligne JSON par échantillon, ~50 Hz) :
//   {"bpm":128.0,"phase":0.25,"beat":42.75,"barPhase":0.5,
//    "playing":true,"peers":1,"timestamp":1763900000000}
//
//   bpm       tempo de la session Link (BPM)
//   phase     phase dans la NOIRE (0..1)  ← c'est elle qui verrouille le rig
//   beat      position absolue en temps (double, partie fractionnaire = phase)
//   barPhase  phase dans la MESURE à 4 temps (0..1)
//   playing   transport de la session (start/stop sync)
//   peers     nombre d'autres participants Link sur le réseau
//   timestamp Date.now() du sample (ms epoch) → extrapolation côté renderer
//
// OPTIONS :
//   --port N          port TCP local (défaut 20801)
//   --set-tempo BPM   force le tempo (mode « tempo master », pour les tests)
//   --set-playing 0|1 force l'état de transport (idem)
//   --verbose         trace l'état sur stdout
//   --help
// ---------------------------------------------------------------------------

// winsock2.h DOIT preceder le SDK : celui-ci utilise htonll() (winsock2)
// alors que ses en-tetes Windows incluent <windows.h>.
#include <winsock2.h>
#include <ws2tcpip.h>

#include <ableton/Link.hpp>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

// Le SDK expose `ableton::Link` (dérivée de `BasicLink<Clock>`). On travaille
// directement sur la classe de base : dans une classe dérivée, les membres
// d'une base dependent exigent `this->`, ce qui rend l'usage externe
// pénible. BasicLink<Clock> expose exactement la même API publique.
using LinkSession = ableton::BasicLink<ableton::link::platform::Clock>;

// Quantums : 1.0 = phase dans la noire, 4.0 = phase dans la mesure à 4 temps.
constexpr double kBeatQuantum = 1.0;
constexpr double kBarQuantum = 4.0;

// Fréquence d'échantillonnage de l'état Link (50 Hz).
constexpr int kPollMs = 20;

// Nombre maximum de clients TCP simultanés (Light Maestro = 1).
constexpr int kMaxClients = 4;

struct Options {
  int port = 20801;
  double tempo = 0.0;
  bool hasTempo = false;
  bool playing = false;
  bool hasPlaying = false;
  bool verbose = false;
};

struct LinkSample {
  double bpm = 120.0;
  double phase = 0.0;
  double beat = 0.0;
  double barPhase = 0.0;
  bool playing = false;
  std::size_t peers = 0;
  long long timestamp = 0;
};

std::atomic<bool> g_running{true};

void printUsage()
{
  std::printf(
    "Light Maestro Link Helper (GPL-3.0-or-later)\n"
    "Usage: link-helper.exe [options]\n"
    "  --port N           port TCP local (defaut 20801)\n"
    "  --set-tempo BPM    force le tempo de la session (mode tempo master)\n"
    "  --set-playing 0|1  force l'etat de transport\n"
    "  --verbose          trace l'etat sur stdout\n"
    "  --help\n");
}

bool parseArgs(int argc, char** argv, Options& opt)
{
  for (int i = 1; i < argc; ++i) {
    const std::string arg = argv[i];
    if (arg == "--help" || arg == "-h") {
      printUsage();
      return false;
    } else if (arg == "--port" && i + 1 < argc) {
      opt.port = std::atoi(argv[++i]);
    } else if (arg == "--set-tempo" && i + 1 < argc) {
      opt.tempo = std::atof(argv[++i]);
      opt.hasTempo = true;
    } else if (arg == "--set-playing" && i + 1 < argc) {
      opt.playing = std::atoi(argv[++i]) != 0;
      opt.hasPlaying = true;
    } else if (arg == "--verbose") {
      opt.verbose = true;
    } else {
      std::fprintf(stderr, "[link-helper] argument inconnu : %s\n", arg.c_str());
      printUsage();
      return false;
    }
  }
  if (opt.port <= 0 || opt.port > 65535) {
    std::fprintf(stderr, "[link-helper] port invalide\n");
    return false;
  }
  return true;
}

/** Timestamp partagé avec le renderer (Date.now() en JS). */
long long nowMillis()
{
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

/**
 * Échantillonne l'état de la session Link.
 *
 * `everPlaying` sert d'heuristique : certains logiciels DJ (rekordbox selon la
 * version, Serato…) activent la session Link mais ne publient PAS l'état
 * start/stop. Dans ce cas `isPlaying()` reste bloqué à false côté Link et on
 * ne peut pas distinguer « pause » de « jamais joué ». On optimiste alors
 * (playing =true dès qu'un pair est connecté) tant qu'aucun état « playing »
 * n'a jamais été observé ; dès qu'on en a vu un, on suit l'état Link (qui
 * devient fiable).
 */
LinkSample sample(const LinkSession& link, bool& everPlaying)
{
  LinkSample s;
  const auto now = link.clock().micros();
  const auto state = link.captureAppSessionState();

  s.bpm = state.tempo();
  s.beat = state.beatAtTime(now, kBeatQuantum);
  s.phase = state.phaseAtTime(now, kBeatQuantum);
  s.barPhase = state.phaseAtTime(now, kBarQuantum) / kBarQuantum;
  s.peers = link.numPeers();

  const bool linkPlaying = state.isPlaying();
  if (linkPlaying) everPlaying = true;
  s.playing = everPlaying ? linkPlaying : (s.peers > 0);

  s.timestamp = nowMillis();
  return s;
}

/** Sérialise l'échantillon en ligne JSON (sans retour à la ligne). */
std::string toJsonLine(const LinkSample& s)
{
  char buf[320];
  const int n = std::snprintf(
    buf, sizeof(buf),
    "{\"bpm\":%.6f,\"phase\":%.6f,\"beat\":%.6f,\"barPhase\":%.6f,"
    "\"playing\":%s,\"peers\":%llu,\"timestamp\":%lld}\n",
    s.bpm,
    s.phase,
    s.beat,
    s.barPhase,
    s.playing ? "true" : "false",
    static_cast<unsigned long long>(s.peers),
    s.timestamp);
  if (n <= 0) return std::string();
  return std::string(buf, static_cast<std::size_t>(n));
}

// ─── Socket TCP ─────────────────────────────────────────────────────────────

struct Client {
  SOCKET sock = INVALID_SOCKET;
  std::string pending; // lignes non encore envoyées
};

SOCKET createListener(int port)
{
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return INVALID_SOCKET;

  BOOL reuse = TRUE;
  setsockopt(s, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(static_cast<unsigned short>(port));
  // Écoute sur le loopback uniquement : le helper n'est jamais exposé au LAN.
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

  if (bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    closesocket(s);
    return INVALID_SOCKET;
  }
  if (listen(s, 4) != 0) {
    closesocket(s);
    return INVALID_SOCKET;
  }
  u_long nonBlocking = 1;
  ioctlsocket(s, FIONBIO, &nonBlocking);
  return s;
}

void closeClient(Client& c)
{
  if (c.sock != INVALID_SOCKET) {
    closesocket(c.sock);
    c.sock = INVALID_SOCKET;
  }
  c.pending.clear();
}

/** Envoie ce qui peut l'être ; le reste reste en attente. */
void flushClient(Client& c)
{
  while (!c.pending.empty()) {
    const int sent = send(c.sock, c.pending.data(), static_cast<int>(c.pending.size()), 0);
    if (sent > 0) {
      c.pending.erase(0, static_cast<std::size_t>(sent));
      continue;
    }
    if (sent < 0 && (WSAGetLastError() == WSAEWOULDBLOCK || WSAGetLastError() == WSAEINPROGRESS)) {
      return; // buffer plein : on retentera au prochain tour
    }
    closeClient(c);
    return;
  }
}

} // namespace

int main(int argc, char** argv)
{
  Options opt;
  if (!parseArgs(argc, argv, opt)) return 1;

  WSADATA wsa{};
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    std::fprintf(stderr, "[link-helper] WSAStartup a echoue\n");
    return 2;
  }

  const SOCKET listener = createListener(opt.port);
  if (listener == INVALID_SOCKET) {
    std::fprintf(stderr, "[link-helper] impossible d'ecouter sur le port %d (WSA %d)\n", opt.port, WSAGetLastError());
    WSACleanup();
    return 3;
  }

  // ── Session Link ─────────────────────────────────────────────────────────
  // Start/stop sync activé AVANT enable() : sans ça, l'état de transport
  // n'est jamais publié dans la session.
  // Initiation par accolades : `LinkSession link(120.0);` serait interprete
  // comme une declaration de fonction (most vexing parse).
  LinkSession link{120.0};
  link.enableStartStopSync(true);
  link.enable(true);

  std::printf("[link-helper] pret sur 127.0.0.1:%d (session Link active)\n", opt.port);
  std::fflush(stdout);

  std::vector<Client> clients(kMaxClients);
  bool everPlaying = false;
  auto nextTick = std::chrono::steady_clock::now();

  while (g_running.load()) {
    // 1. Accepter les nouveaux clients (non bloquant).
    for (;;) {
      sockaddr_in peer{};
      int peerLen = sizeof(peer);
      const SOCKET c = accept(listener, reinterpret_cast<sockaddr*>(&peer), &peerLen);
      if (c == INVALID_SOCKET) break;
      u_long nonBlocking = 1;
      ioctlsocket(c, FIONBIO, &nonBlocking);
      bool placed = false;
      for (auto& client : clients) {
        if (client.sock == INVALID_SOCKET) {
          client.sock = c;
          client.pending.clear();
          placed = true;
          break;
        }
      }
      if (!placed) closesocket(c);
      std::printf("[link-helper] client connecte\n");
      std::fflush(stdout);
    }

    // 2. Mode « tempo master » : on impose tempo / transport (tests).
    if (opt.hasTempo || opt.hasPlaying) {
      auto state = link.captureAppSessionState();
      const auto now = link.clock().micros();
      bool dirty = false;
      if (opt.hasTempo && state.tempo() != opt.tempo) {
        state.setTempo(opt.tempo, now);
        dirty = true;
      }
      if (opt.hasPlaying && state.isPlaying() != opt.playing) {
        state.setIsPlaying(opt.playing, now);
        dirty = true;
      }
      if (dirty) link.commitAppSessionState(state);
    }

    // 3. Échantillonner + publier.
    const LinkSample s = sample(link, everPlaying);
    const std::string line = toJsonLine(s);
    if (opt.verbose) {
      std::printf("[link-helper] %s", line.c_str());
      std::fflush(stdout);
    }
    for (auto& client : clients) {
      if (client.sock == INVALID_SOCKET) continue;
      client.pending += line;
      if (client.pending.size() > 65536) {
        closeClient(client);
        continue;
      }
      flushClient(client);
    }

    // 4. Attendre le prochain tick (20 ms).
    nextTick += std::chrono::milliseconds(kPollMs);
    const auto nowTick = std::chrono::steady_clock::now();
    if (nextTick > nowTick) {
      std::this_thread::sleep_for(nextTick - nowTick);
    } else {
      nextTick = nowTick; // on a pris du retard : on repart de maintenant
    }
  }

  for (auto& client : clients) closeClient(client);
  closesocket(listener);
  WSACleanup();
  return 0;
}

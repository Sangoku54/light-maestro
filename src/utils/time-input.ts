/**
 * time-input — saisie de DURÉES/INSTANTS identique à la timeline.
 *
 * La timeline (TrackTimeline `fmt`) affiche le temps en `M:SS.Dixième`
 * (ex. « 1:23.4 »). Les modales d'édition de blocs acceptaient uniquement
 * des SECONDES brutes (« 83.4 ») — deux représentations pour la même chose,
 * source d'erreurs de lecture (l'utilisateur voit 1:23.4 sur la timeline et
 * doit deviner 83.4 dans le champ).
 *
 * Ces deux helpers unifient les deux mondes :
 *  - `formatTimeInput` : secondes → « M:SS.Dixième » (MÊME format que la
 *    timeline, y compris au-delà d'une heure : « 61:05.0 ») ;
 *  - `parseTimeInput` : accepte « 1:23.4 », « 1:23 », « 83.4 », « 83,4 »
 *    (virgule française), « 1:23,4 », espaces — retourne des secondes, ou
 *    null si la saisie est invalide (l'appelant garde alors la valeur
 *    précédente : jamais de NaN écrit dans le show).
 */

/**
 * Formatage identique à la timeline (TrackTimeline `fmt` — même implémentation).
 * Arrondi au dixième via entiers de dixièmes : le floor brut de `(s%1)*10`
 * dérive en flottants binaires (42.8 s = 42.799999… en binaire → affichait
 * « 0:42.7 », et 42.8 relu donnait « 0:42.7 » → dérive à chaque ouverture).
 * round(s*10) élimine la dérive ET affiche la valeur voulue.
 */
export function formatTimeInput(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0:00.0';
  const tenths = Math.round(s * 10);
  const m = Math.floor(tenths / 600);
  const sec = Math.floor((tenths % 600) / 10);
  const d = tenths % 10;
  return `${m}:${String(sec).padStart(2, '0')}.${d}`;
}

/**
 * Analyse une saisie de temps → secondes.
 * Formats acceptés : « SS[.,D] », « M:SS[.,D] », « H:MM:SS[.,D] » (les
 * minutes/secondes sont sur 2 chiffres ou moins), virgule décimale
 * française tolérée, espaces ignorés. null si invalide.
 */
export function parseTimeInput(text: string): number | null {
  const t = String(text ?? '').trim().replace(/\s+/g, '');
  if (!t) return null;
  // Virgule décimale → point (uniquement si pas déjà de point : « 1,5 » et « 1.5 » → 1.5).
  const norm = t.includes('.') ? t : t.replace(',', '.');
  const parts = norm.split(':');
  if (parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === '' || !/^\d+(\.\d+)?$/.test(p)) return null;
    const v = Number(p);
    if (!Number.isFinite(v) || v < 0) return null;
    // Chaîne H:MM:SS → minutes → secondes : total = total*60 + segment.
    // Symétrique de formatTimeInput (qui ne borne PAS les minutes : un show
    // de 75 min affiche « 75:30.0 » et doit se relire « 75:30 »).
    total = total * 60 + v;
  }
  if (!Number.isFinite(total) || total < 0) return null;
  return Math.round(total * 100) / 100;
}

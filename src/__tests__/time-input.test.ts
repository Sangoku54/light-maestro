/**
 * time-input — saisie de temps IDENTIQUE à la timeline.
 * Bug utilisateur : la timeline affiche « M:SS.D » mais les modales
 * d'édition de blocs n'acceptaient que des secondes brutes → erreurs de
 * conversion. Ces tests verrouillent format ↔ parse ↔ timeline.
 */
import { describe, it, expect } from 'vitest';
import { formatTimeInput, parseTimeInput } from '../utils/time-input';

describe('formatTimeInput — même format que la timeline (TrackTimeline fmt)', () => {
  // Référence : MÊME implémentation que TrackTimeline `fmt` (arrondi au
  // dixième via entiers de dixièmes — le floor brut dérivait en flottants).
  const timelineFmt = (s: number) => {
    if (!Number.isFinite(s) || s < 0) return '0:00.0';
    const tenths = Math.round(s * 10);
    const m = Math.floor(tenths / 600);
    const sec = Math.floor((tenths % 600) / 10);
    const d = tenths % 10;
    return `${m}:${String(sec).padStart(2, '0')}.${d}`;
  };

  it('identique au fmt de la timeline sur une grille de valeurs', () => {
    for (const s of [0, 0.04, 0.5, 4.32, 9.99, 59.94, 60, 83.45, 90, 123.4, 599.9, 3661.7, 4530.25]) {
      expect(formatTimeInput(s)).toBe(timelineFmt(s));
    }
  });

  it('cas simples', () => {
    expect(formatTimeInput(0)).toBe('0:00.0');
    expect(formatTimeInput(5)).toBe('0:05.0');
    expect(formatTimeInput(83.4)).toBe('1:23.4');
    expect(formatTimeInput(125)).toBe('2:05.0');
  });

  it('dérive flottante corrigée : 42.8 affiche « 0:42.8 » (pas « 0:42.7 »)', () => {
    // 42.8 en binaire = 42.799999… : le floor brut de (s%1)*10 affichait 7.
    expect(formatTimeInput(42.8)).toBe('0:42.8');
    expect(formatTimeInput(59.9)).toBe('0:59.9');
    expect(formatTimeInput(0.3)).toBe('0:00.3');
  });

  it('négatif / NaN → 0:00.0 (jamais de sortie cassée)', () => {
    expect(formatTimeInput(-5)).toBe('0:00.0');
    expect(formatTimeInput(NaN)).toBe('0:00.0');
    expect(formatTimeInput(Infinity)).toBe('0:00.0');
  });
});

describe('parseTimeInput — formats acceptés', () => {
  it('M:SS.D (format timeline)', () => {
    expect(parseTimeInput('1:23.4')).toBe(83.4);
    expect(parseTimeInput('0:05.0')).toBe(5);
    expect(parseTimeInput('2:05')).toBe(125);
    expect(parseTimeInput('0:00.0')).toBe(0);
  });

  it('secondes brutes (compatibilité ascendante)', () => {
    expect(parseTimeInput('83.4')).toBe(83.4);
    expect(parseTimeInput('125')).toBe(125);
    expect(parseTimeInput('0.5')).toBe(0.5);
  });

  it('virgule décimale française', () => {
    expect(parseTimeInput('83,4')).toBe(83.4);
    expect(parseTimeInput('1:23,4')).toBe(83.4);
  });

  it('H:MM:SS toléré', () => {
    expect(parseTimeInput('1:00:00')).toBe(3600);
    expect(parseTimeInput('0:01:30.5')).toBe(90.5);
  });

  it('espaces ignorés', () => {
    expect(parseTimeInput(' 1 : 23.4 ')).toBe(83.4);
  });

  it('minutes > 59 relues symétriquement (formatTimeInput ne borne pas)', () => {
    expect(parseTimeInput('75:30')).toBe(75 * 60 + 30);
    expect(formatTimeInput(75 * 60 + 30)).toBe('75:30.0');
    expect(parseTimeInput(formatTimeInput(4530))).toBe(4530);
  });

  it('stable aller-retour : format → parse → format ne dérive jamais', () => {
    // Invariant réel : ce qui s'affiche se relit tel quel (pas de dérive
    // entre deux ouvertures de la modale). Le floor au dixième (comme le fmt
    // de la timeline + flottants binaires : 42.9 → « 0:42.8 ») est ASSUMÉ et
    // IDENTIQUE à la timeline — l'important est la stabilité, pas l'arrondi.
    for (const s of [0, 0.3, 1.7, 42.9, 59.9, 60, 83.4, 125.05, 3599.9, 4530.2]) {
      const shown = formatTimeInput(s);
      const back = parseTimeInput(shown);
      expect(back).not.toBeNull();
      expect(formatTimeInput(back!)).toBe(shown);
    }
  });

  it('invalides → null (l\'appelant garde la valeur précédente)', () => {
    expect(parseTimeInput('')).toBeNull();
    expect(parseTimeInput('abc')).toBeNull();
    expect(parseTimeInput('1:2:3:4')).toBeNull();
    expect(parseTimeInput(':23')).toBeNull();
    expect(parseTimeInput('1:')).toBeNull();
    expect(parseTimeInput('-5')).toBeNull();
    expect(parseTimeInput('1.2.3')).toBeNull();
  });
});

import type { TerminalSession } from "./session";

/**
 * Terminais vivos, indexados pelo id do painel.
 *
 * Mora fora de `session.ts` de propósito: o store precisa deste mapa, e
 * importá-lo de lá arrastava o xterm inteiro para qualquer janela que use o
 * store — inclusive as de logs, que não têm terminal.
 */
export const terminals = new Map<string, TerminalSession>();

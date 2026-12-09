/**
 * Cálculo de uso de tokens y costo estimado.
 *
 * Fuente de verdad del uso: la sesión de OpenCode (`cost` y `tokens`). Si el
 * proveedor no reporta costo (> 0), se estima con el precio por millón de
 * tokens del catálogo de modelos visible en OpenCode.
 *
 * Límites conocidos (se reflejan en `cost_basis`):
 *  - Se usa el precio base o el tramo de contexto que corresponde al tamaño
 *    observado de la sesión; no se modelan descuentos por hora ni promociones.
 *  - Los tokens de razonamiento se facturan al precio de salida.
 *  - El costo es una estimación, no una factura.
 */

import type { ReviewUsage, TokenUsage } from "./db.js";

export interface SessionUsageSnapshot {
  sessionId: string;
  model: string;
  variant: string | null;
  tokens: TokenUsage;
  costUsd: number;
}

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  basis: string;
  pricingKind: "metered" | "free" | "subscription" | "local" | "unknown";
}

export interface UsageDeps {
  getSessionUsage: (sessionID: string) => Promise<SessionUsageSnapshot | null>;
  getModelPrice: (model: string, contextTokens: number) => Promise<ModelPrice | null>;
}

export function zeroTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

export function emptyUsage(sessionId: string | null): ReviewUsage {
  return {
    sessionId,
    tokens: zeroTokens(),
    costUsd: 0,
    costSource: "unknown",
    costBasis: null,
  };
}

/** Precio del catálogo, en USD por millón de tokens. */
export function catalogCostUsd(tokens: TokenUsage, price: ModelPrice): number {
  const micros =
    tokens.input * price.input +
    (tokens.output + tokens.reasoning) * price.output +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite * price.cacheWrite;
  return Math.round((micros / 1_000_000) * 1_000_000) / 1_000_000;
}

/**
 * Convierte una instantánea de sesión en la fila que guarda `review_submit`.
 * Si el proveedor reporta costo, se usa tal cual; si no, se estima.
 */
export function captureUsage(
  snapshot: SessionUsageSnapshot | null,
  price: ModelPrice | null,
  sessionId: string | null,
): ReviewUsage {
  if (!snapshot) return emptyUsage(sessionId);
  if (snapshot.costUsd > 0) {
    return {
      sessionId: snapshot.sessionId,
      tokens: snapshot.tokens,
      costUsd: snapshot.costUsd,
      costSource: "provider",
      costBasis: "cost reportado por el proveedor",
    };
  }
  if (price?.pricingKind === "subscription") {
    return {
      sessionId: snapshot.sessionId,
      tokens: snapshot.tokens,
      costUsd: 0,
      costSource: "subscription",
      costBasis: "suscripción sin precio; cuota estimada, no oficial",
    };
  }
  if (price?.pricingKind === "free") {
    return {
      sessionId: snapshot.sessionId,
      tokens: snapshot.tokens,
      costUsd: 0,
      costSource: "free",
      costBasis: "modelo gratuito del catálogo",
    };
  }
  if (price?.pricingKind === "local") {
    return {
      sessionId: snapshot.sessionId,
      tokens: snapshot.tokens,
      costUsd: 0,
      costSource: "local",
      costBasis: "modelo local; sin coste de proveedor",
    };
  }
  if (price) {
    return {
      sessionId: snapshot.sessionId,
      tokens: snapshot.tokens,
      costUsd: catalogCostUsd(snapshot.tokens, price),
      costSource: "catalog",
      costBasis: price.basis,
    };
  }
  return {
    sessionId: snapshot.sessionId,
    tokens: snapshot.tokens,
    costUsd: 0,
    costSource: "unknown",
    costBasis: "sin precio en el catálogo y proveedor sin costo reportado",
  };
}

/**
 * Pesos de tokens para presupuestar modelos sin precio (Ollama, tarifa plana).
 * No son una factura: aproximan el coste relativo de cada tipo de token.
 * Entrada fresca = 1; caché leída = 0,25; caché escrita = 1,25;
 * salida y razonamiento = 4.
 */
export const TOKEN_WEIGHTS = {
  input: 1,
  cacheRead: 0.25,
  cacheWrite: 1.25,
  output: 4,
  reasoning: 4,
} as const;

export function weightedTokens(tokens: TokenUsage): number {
  return Math.round(
    tokens.input * TOKEN_WEIGHTS.input +
      tokens.cacheRead * TOKEN_WEIGHTS.cacheRead +
      tokens.cacheWrite * TOKEN_WEIGHTS.cacheWrite +
      (tokens.output + tokens.reasoning) * TOKEN_WEIGHTS.output,
  );
}

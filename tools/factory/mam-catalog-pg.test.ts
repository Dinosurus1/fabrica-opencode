/**
 * Sincronización del catálogo contra PostgreSQL real (esquema aislado).
 * Requiere FACTORY_TEST_DATABASE_URL; nunca la base de producción.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { Pool } from "pg";
import { createMamStore } from "./mam-db.js";

const url = process.env.FACTORY_TEST_DATABASE_URL;
const skip = !url ? "FACTORY_TEST_DATABASE_URL no definida" : /\/opencode_memory(\?|$)/.test(url) ? "se rechaza la base de producción" : false;

const MIGRATIONS = ["001_factory.sql", "002_quality_gates.sql", "003_usage.sql", "004_orchestration.sql", "005_review_severity.sql",
  "006_model_agent_management.sql", "007_execution_budgets.sql", "008_budget_units.sql", "011_hybrid_routing.sql"];

async function withCatalogDb(run: (pool: Pool) => Promise<void>) {
  const pg = createRequire(import.meta.url)("pg") as typeof import("pg");
  const schema = `factory_catalog_test_${randomUUID().replaceAll("-", "")}`;
  assert.ok(url);
  const connection = new URL(url);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: connection.href, max: 2, connectionTimeoutMillis: 5_000 });
  let created = false;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    created = true;
    for (const file of MIGRATIONS) await pool.query(await readFile(`migrations/${file}`, "utf8"));
    await run(pool);
  } finally {
    try {
      if (created) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

test("PG: la sincronización marca como missing lo que el proveedor ya no ofrece y lo recupera si vuelve", { skip }, async () => {
  await withCatalogDb(async (pool) => {
    const store = createMamStore((sql, params) => pool.query(sql, params as unknown[]) as never);
    const free = (modelId: string) => ({ providerId: "opencode", modelId, pricingKind: "free" as const });
    const local = { providerId: "ollama", modelId: "qwen3:4b", pricingKind: "local" as const };
    await store.syncCatalog([free("viejo-free"), free("vigente-free"), local], []);
    // Segunda sincronización: OpenCode ya no ofrece `viejo-free` y Ollama está apagado.
    await store.syncCatalog([free("vigente-free"), free("nuevo-free")], []);
    const status = async (provider: string, model: string) =>
      (await pool.query<{ status: string }>("SELECT status FROM factory_models WHERE provider_id = $1 AND model_id = $2", [provider, model])).rows[0]?.status;
    assert.equal(await status("opencode", "viejo-free"), "missing");
    assert.equal(await status("opencode", "vigente-free"), "active");
    assert.equal(await status("opencode", "nuevo-free"), "active");
    assert.equal(await status("ollama", "qwen3:4b"), "active", "un proveedor ausente de la sincronización no se toca");
    await store.syncCatalog([free("viejo-free")], []);
    assert.equal(await status("opencode", "viejo-free"), "active", "vuelve a estar activo si reaparece");
  });
});

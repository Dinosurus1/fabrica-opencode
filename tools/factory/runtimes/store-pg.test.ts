/**
 * Claims concurrentes contra PostgreSQL real. Requiere
 * FACTORY_TEST_DATABASE_URL apuntando a una base de pruebas con la migración
 * 013 aplicada; sin ella, el test se salta (no toca ninguna base por defecto).
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createPgRtStore, type PgPoolLike } from "./store.js";

const url = process.env.FACTORY_TEST_DATABASE_URL;
const skip = !url ? "FACTORY_TEST_DATABASE_URL no definida" : /\/opencode_memory(\?|$)/.test(url) ? "se rechaza la base de producción" : false;

test("PG: dos procesos reclaman archivos solapados a la vez → uno gana, el otro se rechaza", { skip }, async () => {
  const pg = createRequire(import.meta.url)("pg") as typeof import("pg");
  const poolA = new pg.Pool({ connectionString: url, max: 2 });
  const poolB = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const storeA = createPgRtStore(poolA as unknown as PgPoolLike);
    const storeB = createPgRtStore(poolB as unknown as PgPoolLike);
    const project = `/tmp/pg-concurrency-${Date.now()}`;
    for (let round = 0; round < 20; round++) {
      const base = { projectPath: project, description: "", difficulty: "easy" as const, acceptance: "x", runtimePreference: [], dependsOn: [], baseRef: "main" };
      const a = await storeA.insertTask({ ...base, title: `A${round}`, role: "impl_repetitive", filesAllowed: [`r${round}/**`] });
      const b = await storeB.insertTask({ ...base, title: `B${round}`, role: "impl_repetitive", filesAllowed: [`r${round}/x.ts`] });
      const results = await Promise.all([
        storeA.claim({ taskId: a.id, projectPath: project, runtime: "claude-code", worktree: "/tmp/a", files: a.filesAllowed, fromStatuses: ["queued"] }),
        storeB.claim({ taskId: b.id, projectPath: project, runtime: "codex", worktree: "/tmp/b", files: b.filesAllowed, fromStatuses: ["queued"] }),
      ]);
      assert.equal(results.filter((r) => r.ok).length, 1, `ronda ${round}: exactamente un claim gana`);
      const loser = results.find((r) => !r.ok);
      assert.match(loser && !loser.ok ? loser.reason : "", /Archivos en uso/);
    }
    const active = await storeA.activeClaims(project);
    assert.equal(active.length, 20);
    // Misma tarea desde dos procesos: solo un claim activo (índice único parcial).
    const base = { projectPath: project, description: "", difficulty: "easy" as const, acceptance: "x", runtimePreference: [], dependsOn: [], baseRef: "main" };
    const same = await storeA.insertTask({ ...base, title: "same", role: "impl_repetitive", filesAllowed: ["same/**"] });
    const both = await Promise.all([
      storeA.claim({ taskId: same.id, projectPath: project, runtime: "claude-code", worktree: "/tmp/s1", files: same.filesAllowed, fromStatuses: ["queued"] }),
      storeB.claim({ taskId: same.id, projectPath: project, runtime: "codex", worktree: "/tmp/s2", files: same.filesAllowed, fromStatuses: ["queued"] }),
    ]);
    assert.equal(both.filter((r) => r.ok).length, 1);
    await poolA.query("DELETE FROM factory_rt_tasks WHERE project_path = $1", [project]);
  } finally {
    await poolA.end();
    await poolB.end();
  }
});

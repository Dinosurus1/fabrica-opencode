import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { contractsDir } from "./cli.js";
import { readServiceEnvVar, serviceEnvFile } from "./service-cli.js";

/** Raíz del repo: sube hasta encontrar plugins/factory/migrations (como la CLI). */
function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, "plugins", "factory", "migrations"))) return dir;
    dir = dirname(dir);
  }
  throw new Error("No se encontró la raíz del repo desde el test.");
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "factory-contracts-"));
}

/** Escribe `$XDG_CONFIG_HOME/factory/servicio.env` y devuelve el entorno resultante. */
async function serviceEnv(xdg: string, contents: string): Promise<NodeJS.ProcessEnv> {
  const dir = join(xdg, "factory");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "servicio.env"), contents);
  return { XDG_CONFIG_HOME: xdg, HOME: join(xdg, "home") };
}

test("contractsDir: el entorno explícito manda sobre servicio.env", async () => {
  const base = await tempDir();
  try {
    const env = await serviceEnv(join(base, "config"), `FACTORY_CONTRACTS_DIR="${join(base, "desde-archivo")}"\n`);
    const explicit = join(base, "desde-env");
    assert.equal(contractsDir({ ...env, FACTORY_CONTRACTS_DIR: explicit }), resolve(explicit));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: usa FACTORY_CONTRACTS_DIR de servicio.env cuando el entorno no la define", async () => {
  const base = await tempDir();
  try {
    const dir = join(base, "contratos");
    const env = await serviceEnv(join(base, "config"), `# Entorno del servicio\nFACTORY_CONTRACTS_DIR=${dir}\nFACTORY_DATABASE_URL='postgres://u@h/factory'\n`);
    assert.equal(contractsDir(env), resolve(dir));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: quita comillas simples y dobles del valor", async () => {
  const base = await tempDir();
  try {
    const single = join(base, "con-comillas-simples");
    const singleEnv = await serviceEnv(join(base, "config-simple"), `FACTORY_CONTRACTS_DIR='${single}'\n`);
    assert.equal(contractsDir(singleEnv), resolve(single));

    const double = join(base, "con comillas dobles");
    const doubleEnv = await serviceEnv(join(base, "config-doble"), `FACTORY_CONTRACTS_DIR="${double}"\n`);
    assert.equal(contractsDir(doubleEnv), resolve(double));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: la última asignación en servicio.env manda aunque la primera esté vacía", async () => {
  const base = await tempDir();
  try {
    const dir = join(base, "contratos actuales");
    for (const first of [join(base, "contratos-antiguos"), "", "''", '""']) {
      const env = await serviceEnv(join(base, "config"), `FACTORY_CONTRACTS_DIR=${first}\r\n  FACTORY_CONTRACTS_DIR="${dir}"  \r\n`);
      assert.equal(contractsDir(env), resolve(dir));
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: una última asignación vacía descarta las anteriores y usa <raíz>/projects", async () => {
  const base = await tempDir();
  try {
    for (const last of ["", "   ", "''", '""']) {
      const env = await serviceEnv(join(base, "config"), `FACTORY_CONTRACTS_DIR=${join(base, "contratos-antiguos")}\nFACTORY_CONTRACTS_DIR=${last}\n`);
      assert.equal(readServiceEnvVar("FACTORY_CONTRACTS_DIR", serviceEnvFile(env)), undefined);
      assert.equal(contractsDir(env), join(repoRoot(), "projects"));
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: respeta HOME cuando no hay XDG_CONFIG_HOME", async () => {
  const base = await tempDir();
  try {
    const home = join(base, "home");
    const dir = join(base, "contratos-home");
    await serviceEnv(join(home, ".config"), `FACTORY_CONTRACTS_DIR=${dir}\n`);
    // El archivo vive en <HOME>/.config/factory/servicio.env, la ruta derivada de HOME.
    assert.equal(serviceEnvFile({ HOME: home }), join(home, ".config", "factory", "servicio.env"));
    assert.equal(contractsDir({ HOME: home }), resolve(dir));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("contractsDir: sin entorno ni archivo cae en <raíz>/projects", async () => {
  const base = await tempDir();
  try {
    const env = { HOME: join(base, "home"), XDG_CONFIG_HOME: join(base, "config") };
    assert.equal(contractsDir(env), join(repoRoot(), "projects"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("readServiceEnvVar: archivo inexistente o clave ausente devuelve undefined", async () => {
  const base = await tempDir();
  try {
    assert.equal(readServiceEnvVar("FACTORY_CONTRACTS_DIR", join(base, "no-existe.env")), undefined);
    const file = join(base, "servicio.env");
    await writeFile(file, `OTRA_CLAVE=1\n# FACTORY_CONTRACTS_DIR=/comentario\nFACTORY_CONTRACTS_DIR_EXTRA=/no\n`);
    assert.equal(readServiceEnvVar("FACTORY_CONTRACTS_DIR", file), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

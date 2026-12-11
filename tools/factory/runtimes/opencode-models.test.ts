import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeFreeModels, parseOpencodeModels } from "./opencode-models.js";

test("parseOpencodeModels: solo líneas proveedor/modelo", () => {
  const out = "aviso: algo\nollama/qwen4:35b-a3b-q4_K_M\n\nopencode/deepseek-v4.1-flash-free\r\nsin barra\n";
  assert.deepEqual(parseOpencodeModels(out), ["ollama/qwen4:35b-a3b-q4_K_M", "opencode/deepseek-v4.1-flash-free"]);
});

test("mergeFreeModels: quita los retirados, añade gratis nuevos y respeta lo que el dueño bloqueó", () => {
  const catalog = [
    { ref: "opencode/beam-free", usable: true, missing: false }, // retirado de OpenCode
    { ref: "opencode/big-pickle", usable: true, missing: false }, // gratis sin sufijo, sigue vivo
    { ref: "opencode/deepseek-v4.1-flash-free", usable: true, missing: true }, // mal marcado: sigue vivo
    { ref: "opencode/prohibido-free", usable: false, missing: false }, // el dueño lo prohibió
  ];
  const live = ["opencode/big-pickle", "opencode/deepseek-v4.1-flash-free", "opencode/prohibido-free", "opencode/iceman-free", "opencode/gpt-6-sol", "ollama/qwen3:4b"];
  assert.deepEqual(mergeFreeModels(catalog, live), ["opencode/big-pickle", "opencode/deepseek-v4.1-flash-free", "opencode/iceman-free"]);
});

test("mergeFreeModels: sin lista viva usa el catálogo sin los retirados", () => {
  const catalog = [
    { ref: "opencode/a-free", usable: true, missing: false },
    { ref: "opencode/b-free", usable: false, missing: false },
    { ref: "opencode/c-free", usable: true, missing: true },
  ];
  assert.deepEqual(mergeFreeModels(catalog, null), ["opencode/a-free"]);
});

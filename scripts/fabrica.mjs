#!/usr/bin/env node
// Entrada de la fábrica: elegir proyecto y entrar con Gemini, Codex, Claude u OpenCode.
// Sin argumentos abre el menú; con argumentos equivale a `factory <comando>`.
if (process.argv.length <= 2) process.argv.push("fabrica");
await import("./factory.mjs");

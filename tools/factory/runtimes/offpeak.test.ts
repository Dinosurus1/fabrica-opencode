import assert from "node:assert/strict";
import { test } from "node:test";
import { isPeak, nextOffPeak, nextPeak, type PeakWindow } from "./offpeak.js";

function bogota(day: string, time: string): Date {
  return new Date(`${day}T${time}:00-05:00`);
}

for (const day of ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]) {
  test(`bordes de lunes a jueves (${day}), independientes de TZ del proceso`, () => {
    for (const [time, expected] of [
      ["00:59", false], ["01:00", true], ["04:59", true], ["05:00", false],
      ["19:59", false], ["20:00", true], ["22:59", true], ["23:00", false],
    ] as const) assert.equal(isPeak(bogota(day, time)), expected, time);
    assert.equal(nextOffPeak(bogota(day, "01:00")).getTime(), bogota(day, "05:00").getTime());
    assert.equal(nextOffPeak(bogota(day, "22:59")).getTime(), bogota(day, "23:00").getTime());
  });
}

test("viernes solo tiene peak de madrugada", () => {
  for (const [time, expected] of [
    ["00:59", false], ["01:00", true], ["04:59", true], ["05:00", false],
    ["19:59", false], ["20:00", false], ["22:59", false], ["23:00", false],
  ] as const) assert.equal(isPeak(bogota("2026-11-20", time)), expected, time);
});

test("sábado entero off-peak y domingo solo peak de noche", () => {
  for (const time of ["00:00", "00:59", "01:00", "04:59", "05:00", "19:59", "20:00", "22:59", "23:00", "23:59"]) {
    const saturday = bogota("2026-11-21", time);
    assert.equal(isPeak(saturday), false, `sábado ${time}`);
    assert.equal(nextOffPeak(saturday).getTime(), saturday.getTime());
    assert.equal(isPeak(bogota("2026-11-22", time)), time >= "20:00" && time < "23:00", `domingo ${time}`);
  }
});

test("segundos y milisegundos respetan [inicio, fin)", () => {
  assert.equal(isPeak(new Date("2026-11-17T00:59:59.999-05:00")), false);
  assert.equal(isPeak(new Date("2026-11-17T01:00:00.001-05:00")), true);
  assert.equal(isPeak(new Date("2026-11-17T04:59:59.999-05:00")), true);
  assert.equal(isPeak(new Date("2026-11-17T05:00:00.001-05:00")), false);
});

test("cruce de día UTC y de semana mantiene el día colombiano", () => {
  assert.equal(isPeak(new Date("2026-11-23T01:00:00Z")), true); // Domingo 20:00.
  assert.equal(nextOffPeak(new Date("2026-11-23T01:00:00Z")).toISOString(), "2026-11-23T04:00:00.000Z");
  assert.equal(isPeak(new Date("2026-11-23T04:59:00Z")), false); // Domingo 23:59.
  assert.equal(isPeak(new Date("2026-11-23T05:00:00Z")), false); // Lunes 00:00.
  assert.equal(isPeak(new Date("2026-11-23T06:00:00Z")), true); // Lunes 01:00.
});

test("UTC-5 fijo también en fechas de verano/invierno de otras zonas", () => {
  for (const day of ["2026-01-05", "2026-07-06"]) {
    assert.equal(isPeak(new Date(`${day}T06:00:00Z`)), true);
    assert.equal(nextOffPeak(new Date(`${day}T06:00:00Z`)).toISOString(), `${day}T10:00:00.000Z`);
  }
});

test("tabla configurable admite solapes, contigüidad y cruce de medianoche", () => {
  const windows: readonly PeakWindow[] = [
    { day: 0, startMinute: 23 * 60, endMinute: 1440 },
    { day: 1, startMinute: 0, endMinute: 60 },
    { day: 1, startMinute: 30, endMinute: 120 },
    { day: 1, startMinute: 120, endMinute: 180 },
  ];
  assert.equal(isPeak(bogota("2026-11-22", "22:59"), windows), false);
  assert.equal(isPeak(bogota("2026-11-23", "00:00"), windows), true);
  assert.equal(nextOffPeak(bogota("2026-11-22", "23:30"), windows).getTime(), bogota("2026-11-23", "03:00").getTime());
  assert.equal(isPeak(bogota("2026-11-23", "03:00"), windows), false);
  assert.equal(isPeak(bogota("2026-11-17", "01:00"), []), false);
});

test("off-peak devuelve now sin compartir el objeto mutable", () => {
  const now = bogota("2026-11-17", "05:00");
  const next = nextOffPeak(now);
  assert.equal(next.getTime(), now.getTime());
  assert.notEqual(next, now);
});

test("rechaza fechas/franjas inválidas y tabla sin salida off-peak", () => {
  assert.throws(() => isPeak(new Date("invalid")), /Fecha no válida/);
  for (const window of [
    { day: 7, startMinute: 0, endMinute: 60 },
    { day: 1, startMinute: 60, endMinute: 60 },
    { day: 1, startMinute: -1, endMinute: 60 },
    { day: 1, startMinute: 0, endMinute: 1441 },
  ]) assert.throws(() => isPeak(new Date(), [window]), /Franja peak no válida/);
  const allWeek = Array.from({ length: 7 }, (_, day) => ({ day, startMinute: 0, endMinute: 1440 }));
  assert.throws(() => nextOffPeak(bogota("2026-11-17", "01:00"), allWeek), /ninguna ventana off-peak/);
});

test("nextPeak calcula el límite temporal de ejecución en los bordes", () => {
  for (const [time, expected] of [
    ["00:59", "01:00"], ["01:00", "01:00"], ["04:59", "04:59"],
    ["05:00", "20:00"], ["19:59", "20:00"], ["20:00", "20:00"], ["22:59", "22:59"],
  ]) assert.equal(nextPeak(bogota("2026-11-17", time!))?.getTime(), bogota("2026-11-17", expected!).getTime());
  assert.equal(nextPeak(bogota("2026-11-17", "23:00"))?.getTime(), bogota("2026-11-18", "01:00").getTime());
});

test("nextPeak salta sábado, cruza UTC y admite tabla sin peak", () => {
  for (const now of [bogota("2026-11-20", "05:00"), bogota("2026-11-21", "00:00"), bogota("2026-11-22", "19:59")]) {
    assert.equal(nextPeak(now)?.toISOString(), "2026-11-23T01:00:00.000Z");
  }
  assert.equal(nextPeak(bogota("2026-11-17", "19:59"), []), null);
  const windows = [{ day: 6, startMinute: 1439, endMinute: 1440 }];
  assert.equal(nextPeak(bogota("2026-11-21", "23:58"), windows)?.getTime(), bogota("2026-11-21", "23:59").getTime());
});

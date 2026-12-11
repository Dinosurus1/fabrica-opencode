import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, FolderPlus, GitBranch, MessagesSquare } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { useProject } from "../components/ProjectContext";
import { Badge, Button, EmptyState, ErrorState, Field, PageHeader, Section, Spinner } from "../components/ui";
import { FABRICA_KEY, fabrica } from "../lib/fabrica";
import { relativeTime, shortPath } from "../lib/format";
import type { ProjectEntry } from "../lib/projects";

interface Borrador {
  ruta: string;
  nombre: string;
  cliente: boolean;
  crear: boolean;
}

const VACIO: Borrador = { ruta: "", nombre: "", cliente: false, crear: false };

export function ProjectsPage() {
  const { projects, otros, project, selectProject, isLoading, error } = useProject();
  const client = useQueryClient();
  const [borrador, setBorrador] = useState<Borrador>(VACIO);
  const [aviso, setAviso] = useState<string | null>(null);

  const registrar = useMutation({
    mutationFn: (body: Borrador) =>
      fabrica.registrarProyecto({ ruta: body.ruta.trim(), nombre: body.nombre.trim() || undefined, cliente: body.cliente, crear: body.crear }),
    onSuccess: async (respuesta) => {
      setBorrador(VACIO);
      setAviso(`${respuesta.nuevo ? "Registrado" : "Actualizado"}: ${respuesta.proyecto.nombre}. Ya puedes abrir un chat en él.`);
      await client.invalidateQueries({ queryKey: [...FABRICA_KEY, "proyectos"] });
      selectProject(respuesta.proyecto.ruta);
    },
  });

  const enviar = (event: FormEvent) => {
    event.preventDefault();
    setAviso(null);
    if (borrador.ruta.trim()) registrar.mutate(borrador);
  };

  const registrados = projects.filter((p) => p.registrado || p.general);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Projects"
        subtitle="Proyectos de la fábrica y «General» para los chats que no son de ningún proyecto. El activo se usa en Sessions, Work, Analytics y el perfil."
      />

      {error ? <ErrorState error={error} /> : null}

      <Section title="Registrar o crear proyecto" description="Una carpeta de tu equipo; la fábrica detecta su relevo (TRASPASO.md, AGENTS.md…) y propone skills por su stack.">
        <form className="grid gap-3 p-4 sm:grid-cols-2" onSubmit={enviar}>
          <Field label="Carpeta" hint="Ruta completa o empezando por ~/, dentro de tu carpeta personal.">
            <input
              className="field font-mono"
              value={borrador.ruta}
              onChange={(event) => setBorrador({ ...borrador, ruta: event.target.value })}
              placeholder="~/Projects/mi-app"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Nombre" hint="Opcional; por defecto, el de la carpeta.">
            <input
              className="field"
              value={borrador.nombre}
              onChange={(event) => setBorrador({ ...borrador, nombre: event.target.value })}
              placeholder="Mi app"
            />
          </Field>
          <label className="flex items-start gap-2 text-xs text-muted">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={borrador.crear}
              onChange={(event) => setBorrador({ ...borrador, crear: event.target.checked })}
            />
            <span>
              <span className="font-medium text-ink">Crear carpeta nueva</span> (proyecto desde cero, con <code>git init</code>)
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs text-muted">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={borrador.cliente}
              onChange={(event) => setBorrador({ ...borrador, cliente: event.target.checked })}
            />
            <span>
              <span className="font-medium text-ink">Proyecto de un cliente</span>: nunca va a modelos gratuitos ni a DeepSeek
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <Button type="submit" variant="primary" disabled={!borrador.ruta.trim() || registrar.isPending}>
              <FolderPlus size={14} /> {registrar.isPending ? "Registrando…" : borrador.crear ? "Crear y registrar" : "Registrar"}
            </Button>
            {registrar.isError ? (
              <span className="text-[11px] text-danger">
                {registrar.error instanceof Error ? registrar.error.message : String(registrar.error)}
              </span>
            ) : null}
            {aviso ? <span className="text-[11px] text-success">{aviso}</span> : null}
          </div>
        </form>
      </Section>

      <Section title="Proyectos" description={`${registrados.filter((p) => p.registrado).length} registrados`}>
        {isLoading ? (
          <div className="p-6">
            <Spinner />
          </div>
        ) : registrados.length === 0 ? (
          <EmptyState icon={<FolderGit2 size={26} />} title="Sin proyectos" description="Registra una carpeta arriba." />
        ) : (
          <ListaProyectos items={registrados} activo={project?.key ?? ""} onPick={selectProject} />
        )}
      </Section>

      {otros.length > 0 ? (
        <Section
          title="Otras carpetas de OpenCode"
          description="Carpetas donde se abrió alguna sesión y que no están registradas (sin temporales ni duplicados)."
        >
          <ListaProyectos
            items={otros}
            activo={project?.key ?? ""}
            onPick={selectProject}
            accion={(item) => (
              <Button
                variant="ghost"
                disabled={registrar.isPending}
                onClick={() => {
                  setAviso(null);
                  registrar.mutate({ ...VACIO, ruta: item.key });
                }}
              >
                Registrar
              </Button>
            )}
          />
        </Section>
      ) : null}
    </div>
  );
}

function ListaProyectos({
  items,
  activo,
  onPick,
  accion,
}: {
  items: ProjectEntry[];
  activo: string;
  onPick: (key: string) => void;
  accion?: (item: ProjectEntry) => ReactNode;
}) {
  return (
    <ul className="divide-y divide-line-soft">
      {items.map((item) => (
        <li key={item.key} className="flex min-w-0 items-center gap-2 pr-3 transition-colors hover:bg-carbon-850/70">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 pl-4 text-left"
            onClick={() => onPick(item.key)}
            aria-current={item.key === activo ? "true" : undefined}
          >
            <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-carbon-800 text-faint">
              {item.general ? <MessagesSquare size={14} /> : <FolderGit2 size={14} />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-xs font-medium text-ink">{item.nombre}</span>
                {item.cliente ? <Badge tone="warning">cliente</Badge> : null}
                {item.key === activo ? <Badge tone="success">activo</Badge> : null}
              </div>
              <div className="truncate font-mono text-[10px] text-faint" title={item.canonical}>
                {shortPath(item.canonical)}
              </div>
            </div>
            <div className="hidden shrink-0 items-center gap-3 text-[11px] text-muted sm:flex">
              {item.vcs ? (
                <Badge>
                  <GitBranch size={11} /> {item.vcs}
                </Badge>
              ) : null}
              <span className="w-20 text-right">{item.time?.active ? relativeTime(item.time.active) : "sin sesiones"}</span>
            </div>
          </button>
          {accion ? accion(item) : null}
        </li>
      ))}
    </ul>
  );
}

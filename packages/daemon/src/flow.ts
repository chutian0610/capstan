/**
 * Minimal flow.yml model + parser for T3. The full schema and validator grow
 * with each ticket (gates in T4-T6, watch triggers in T7); the parser stays a
 * deliberately tiny YAML-subset reader until then (spec §10).
 */
export interface ManualInputField {
  name: string;
  type: "text" | "multi-file";
  label: string;
}

export interface FlowWatch {
  /** Directory watched for new files (relative to the workspace root). */
  dir: string;
  /** File extensions that trigger (default: .md/.txt when absent). */
  extensions: string[];
  /**
   * Where a committed source file moves after its chain completes (relative
   * to the workspace root). Absent = no archiving. Part of the flow snapshot
   * (ADR-0004): archiving is the pack's business, declared as data.
   */
  archiveTo?: string;
}

export interface FlowTrigger {
  manual: { inputs: ManualInputField[] };
  watch?: FlowWatch;
  /** Cron schedule ("m h dom mon dow"); the daemon mounts a trigger for it. */
  schedule?: { cron: string };
}

export interface FlowStage {
  name: string;
  /** Skill name resolved from the pack; becomes the session system prompt. */
  skill: string;
  /** Physical tool whitelist (user story 5); empty = no tools */
  tools: string[];
  /** Placeholder gates land in T4; absent = no gate. */
  gate?: unknown;
  /** Per-Stage model/provider (user story 51); consumed by the real runner. */
  provider?: string;
  model?: string;
  /**
   * Thinking effort for this Stage (off…max). The model clamps it to what
   * it supports; a stage that doesn't say inherits the pack's.
   */
  thinkingLevel?: string;
}

export interface FlowDefinition {
  name: string;
  title: string;
  triggers: FlowTrigger;
  stages: FlowStage[];
}

export class FlowParseError extends Error {}

export function parseFlow(raw: string): FlowDefinition {
  const lines = tokenize(raw);
  if (lines.length === 0) throw new FlowParseError("flow: empty document");
  const [rootNode] = parseMapping(lines, 0, 0);
  const root = rootNode.value;
  const name = requireString(root, "name");
  const title = requireString(root, "title");

  const triggersNode = root.nodes.triggers;
  if (!triggersNode || triggersNode.kind !== "mapping") throw new FlowParseError("flow: missing triggers");
  const manualNode = triggersNode.value.nodes.manual;
  if (!manualNode || manualNode.kind !== "mapping") throw new FlowParseError("flow: triggers.manual is required (v1)");
  const inputs: ManualInputField[] = [];
  const inputsNode = manualNode.value.nodes.inputs;
  if (inputsNode && inputsNode.kind === "list") {
    for (const item of inputsNode.value.items) {
      if (item.kind !== "mapping") throw new FlowParseError("flow: inputs items must be mappings");
      inputs.push({
        name: requireString(item.value, "name"),
        type: parseInputType(requireString(item.value, "type")),
        label: requireString(item.value, "label"),
      });
    }
  }

  const stages: FlowStage[] = [];
  const stagesNode = root.nodes.stages;
  if (stagesNode && stagesNode.kind === "list") {
    for (const item of stagesNode.value.items) {
      if (item.kind !== "mapping") throw new FlowParseError("flow: stages items must be mappings");
      const stage: FlowStage = {
        name: requireString(item.value, "name"),
        skill: requireString(item.value, "skill"),
        tools: readStringList(item.value.nodes.tools),
      };
      const provider = item.value.nodes.provider;
      if (provider && provider.kind === "scalar") stage.provider = provider.value;
      const model = item.value.nodes.model;
      if (model && model.kind === "scalar") stage.model = model.value;
      const thinkingLevel = item.value.nodes.thinkingLevel;
      if (thinkingLevel && thinkingLevel.kind === "scalar") stage.thinkingLevel = thinkingLevel.value ?? undefined;
      const gate = item.value.nodes.gate;
      if (gate) stage.gate = nodeToPlain(gate);
      stages.push(stage);
    }
  }
  const scheduleNode = triggersNode.value.nodes.schedule;
  let schedule: { cron: string } | undefined;
  if (scheduleNode && scheduleNode.kind === "mapping") {
    const cronNode = scheduleNode.value.nodes.cron;
    if (cronNode && cronNode.kind === "scalar" && cronNode.value) {
      schedule = { cron: cronNode.value };
    }
  }
  const watchNode = triggersNode.value.nodes.watch;
  let watch: FlowWatch | undefined;
  if (watchNode && watchNode.kind === "mapping") {
    const dirNode = watchNode.value.nodes.dir;
    const archiveToNode = watchNode.value.nodes.archiveTo;
    watch = {
      dir: dirNode && dirNode.kind === "scalar" && dirNode.value ? dirNode.value : "inbox",
      extensions: readStringList(watchNode.value.nodes.extensions),
      ...(archiveToNode && archiveToNode.kind === "scalar" && archiveToNode.value
        ? { archiveTo: archiveToNode.value }
        : {}),
    };
  }
  return {
    name,
    title,
    triggers: {
      manual: { inputs },
      ...(watch ? { watch } : {}),
      ...(schedule ? { schedule } : {}),
    },
    stages,
  };
}

function parseInputType(value: string): ManualInputField["type"] {
  if (value === "text" || value === "multi-file") return value;
  throw new FlowParseError(`flow: unknown input type: ${value}`);
}

// ---- tiny YAML subset (recursive descent) ----
// Supports what flow.yml needs today: nested mappings, lists of scalars,
// lists of mappings, scalars; # comments; indentation-delimited. Replaced by a
// real parser when the full validator lands (spec §10).

interface YamlScalarNode {
  kind: "scalar";
  value: string;
}
interface YamlMappingNode {
  kind: "mapping";
  value: { nodes: Record<string, YamlNode> };
}
interface YamlListNode {
  kind: "list";
  value: { items: YamlNode[] };
}
type YamlNode = YamlScalarNode | YamlMappingNode | YamlListNode;

interface Line {
  indent: number;
  text: string;
}

function tokenize(raw: string): Line[] {
  return raw
    .split("\n")
    .map((rawLine) => ({ indent: rawLine.length - rawLine.trimStart().length, text: rawLine.trim() }))
    .filter((line) => line.text.length > 0 && !line.text.startsWith("#"));
}

/** Parse a mapping at exactly `indent`; returns [node, nextIndex]. */
function parseMapping(lines: Line[], start: number, indent: number): [YamlMappingNode, number] {
  const nodes: Record<string, YamlNode> = {};
  let i = start;
  while (i < lines.length && lines[i]!.indent === indent) {
    const kv = /^([^:]+):\s*(.*)$/.exec(lines[i]!.text);
    if (!kv) throw new FlowParseError(`flow: expected key: value, got "${lines[i]!.text}"`);
    const key = kv[1]!.trim();
    const rest = kv[2]!.trim();
    i++;
    if (rest.length > 0) {
      nodes[key] = { kind: "scalar", value: stripQuotes(rest) };
    } else {
      const [child, next] = parseBlock(lines, i, indent);
      nodes[key] = child;
      i = next;
    }
  }
  return [{ kind: "mapping", value: { nodes } }, i];
}

/** Parse a nested block (list or mapping) below a bare key. */
function parseBlock(lines: Line[], start: number, parentIndent: number): [YamlNode, number] {
  const line = lines[start];
  if (!line || line.indent <= parentIndent) {
    return [{ kind: "scalar", value: "" }, start];
  }
  const childIndent = line.indent;
  if (line.text.startsWith("- ")) {
    const items: YamlNode[] = [];
    let i = start;
    while (i < lines.length && lines[i]!.indent === childIndent && lines[i]!.text.startsWith("- ")) {
      const rest = lines[i]!.text.slice(2).trim();
      const kv = /^([^:]+):\s*(.*)$/.exec(rest);
      if (kv && rest.includes(":")) {
        // Mapping item: first key inline after "- ", continuation lines below.
        // Parse a synthetic array starting at the inline key; the returned next
        // index tells us exactly how many continuation lines were consumed
        // (including nested lists like tools under a stage).
        const itemIndent = childIndent + 2;
        const inline: Line = { indent: itemIndent, text: rest };
        const [mapping, consumed] = parseMapping([inline, ...lines.slice(i + 1)], 0, itemIndent);
        items.push(mapping);
        i += consumed; // consumed counts the synthetic inline line + continuations
      } else {
        items.push({ kind: "scalar", value: stripQuotes(rest) });
        i++;
      }
    }
    return [{ kind: "list", value: { items } }, i];
  }
  return parseMapping(lines, start, childIndent);
}

function readStringList(node: YamlNode | undefined): string[] {
  if (!node || node.kind !== "list") return [];
  return node.value.items.map((item) => (item.kind === "scalar" ? item.value : JSON.stringify(item)));
}

function nodeToPlain(node: YamlNode): unknown {
  if (node.kind === "scalar") return node.value;
  if (node.kind === "list") return node.value.items.map(nodeToPlain);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.value.nodes)) out[key] = nodeToPlain(value);
  return out;
}

function requireString(node: YamlMappingNode["value"], key: string): string {
  const child = node.nodes[key];
  if (!child || child.kind !== "scalar") throw new FlowParseError(`flow: missing string field "${key}"`);
  return child.value;
}

function stripQuotes(value: string): string {
  const q = value[0];
  if ((q === '"' || q === "'") && value.endsWith(q)) return value.slice(1, -1);
  return value;
}

#!/usr/bin/env node
// DSH Relay protocol v1 契约校验：
// 1) 所有 JSON 可解析；2) fixtures 按 manifest 通过/拒绝 JSON Schema（draft 2020-12）；
// 3) 对关键 fixture 做 schema 无法表达的语义不变量检查；4) manifest 覆盖全部 fixture 文件。
// 注：schema 严格（additionalProperties:false）只用于契约校验；运行时对未知字段/未知事件的容忍规则见 v1.md §9。
// 用法：在 protocol/ 目录执行 `npm install` 后 `npm run validate`。
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const protocolDir = path.resolve(here, "..");
const schemaDir = path.join(protocolDir, "schema", "v1");
const fixturesDir = path.join(protocolDir, "fixtures", "v1");

let Ajv2020;
try {
  ({ default: Ajv2020 } = await import("ajv/dist/2020.js"));
} catch {
  console.error("缺少依赖 ajv。请在 protocol/ 目录执行 `npm install`（需要 Node.js 20+），然后运行 `npm run validate`。");
  process.exit(1);
}

const failures = [];
const fail = (message) => failures.push(message);
const rel = (file) => path.relative(protocolDir, file).replaceAll("\\", "/");

function readJson(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    fail(`${rel(file)}: 无法读取（${error.message}）`);
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${rel(file)}: JSON 解析失败（${error.message}）`);
    return undefined;
  }
}

function listJson(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listJson(full, relPath));
    else if (name.endsWith(".json")) out.push(relPath);
  }
  return out;
}

// ---------- 加载 schema ----------
const ajv = new Ajv2020({ strict: false, allErrors: true });
const schemaIds = new Map();
for (const name of readdirSync(schemaDir).filter((n) => n.endsWith(".schema.json")).sort()) {
  const file = path.join(schemaDir, name);
  const schema = readJson(file);
  if (!schema) continue;
  if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema") fail(`${rel(file)}: $schema 必须是 draft 2020-12`);
  if (typeof schema.$id !== "string") { fail(`${rel(file)}: 缺少 $id`); continue; }
  try {
    ajv.addSchema(schema);
    schemaIds.set(name, schema.$id);
  } catch (error) {
    fail(`${rel(file)}: 注册 schema 失败（${error.message}）`);
  }
}

// ---------- 语义不变量 ----------
function checkContiguousSeq(label, events) {
  for (let i = 1; i < events.length; i += 1) {
    if (events[i].seq !== events[i - 1].seq + 1) fail(`${label}: 事件 seq 不连续（${events[i - 1].seq} → ${events[i].seq}）`);
  }
  for (const event of events) if (!Number.isInteger(event.seq) || event.seq < 1) fail(`${label}: 事件 seq 必须是 >=1 的整数`);
}

function checkOptions(label, data) {
  const { models, team } = data;
  const modelIds = new Set();
  for (const model of models.options) {
    if (modelIds.has(model.id)) fail(`${label}: 模型 id 重复（${model.id}）`);
    modelIds.add(model.id);
    const r = model.reasoning;
    const rIds = new Set(r.options.map((o) => o.id));
    if (rIds.size !== r.options.length) fail(`${label}: 模型 ${model.id} 的推理等级 id 重复`);
    if (r.supported) {
      if (r.options.length === 0) fail(`${label}: 模型 ${model.id} reasoning.supported=true 但 options 为空`);
      if (r.defaultOptionId === null || !rIds.has(r.defaultOptionId)) fail(`${label}: 模型 ${model.id} 的 defaultOptionId 不在 options 中`);
    } else if (r.options.length !== 0 || r.defaultOptionId !== null) {
      fail(`${label}: 模型 ${model.id} reasoning.supported=false 时 options 必须为空且 defaultOptionId 必须为 null`);
    }
  }
  if (models.supported) {
    if (models.options.length === 0) fail(`${label}: models.supported=true 时至少需要一个模型`);
    if (models.defaultModelId === null || !modelIds.has(models.defaultModelId)) fail(`${label}: defaultModelId 不在 models.options 中`);
  } else if (models.options.length !== 0 || models.defaultModelId !== null) {
    fail(`${label}: models.supported=false 时 options 必须为空且 defaultModelId 必须为 null`);
  }
  const p = team.parallelLimit;
  if (!team.supported) {
    if (team.defaultEnabled) fail(`${label}: team.supported=false 时 defaultEnabled 必须为 false`);
    if (p.supported || p.min !== null || p.max !== null || p.default !== null) fail(`${label}: team.supported=false 时 parallelLimit 必须全部为不支持/null`);
  } else if (p.supported) {
    if (![p.min, p.max, p.default].every(Number.isInteger)) fail(`${label}: parallelLimit.supported=true 时 min/max/default 必须是整数`);
    else if (!(p.min <= p.default && p.default <= p.max)) fail(`${label}: parallelLimit 必须满足 min <= default <= max`);
  } else if (p.min !== null || p.max !== null || p.default !== null) {
    fail(`${label}: parallelLimit.supported=false 时 min/max/default 必须为 null`);
  }
}

function checkSettings(label, settings, options) {
  const { models, team } = options;
  const model = models.options.find((m) => m.id === settings.modelId);
  if (models.supported) {
    if (!model) fail(`${label}: settings.modelId 不在 options.models 中`);
  } else if (settings.modelId !== null) fail(`${label}: models.supported=false 时 settings.modelId 必须为 null`);
  if (model) {
    const r = model.reasoning;
    if (r.supported) {
      if (!r.options.some((o) => o.id === settings.reasoning)) fail(`${label}: settings.reasoning 不是模型 ${model.id} 支持的等级`);
    } else if (settings.reasoning !== null) fail(`${label}: 模型 ${model.id} 不支持推理等级时 settings.reasoning 必须为 null`);
  }
  if (!team.supported && settings.teamEnabled !== false) fail(`${label}: team.supported=false 时 teamEnabled 必须为 false`);
  const p = team.parallelLimit;
  if (p.supported) {
    if (!Number.isInteger(settings.teamMaxParallel) || settings.teamMaxParallel < p.min || settings.teamMaxParallel > p.max) fail(`${label}: teamMaxParallel 超出并行上限范围`);
  } else if (settings.teamMaxParallel !== null) fail(`${label}: parallelLimit.supported=false 时 teamMaxParallel 必须为 null`);
}

function checkSnapshot(label, data) {
  const { events, latestSeq, oldestSeq, hasMoreBefore } = data;
  checkContiguousSeq(label, events);
  if (events.length === 0) {
    if (latestSeq !== 0) fail(`${label}: events 为空时 latestSeq 必须为 0`);
    if (oldestSeq !== null || hasMoreBefore !== false) fail(`${label}: events 为空时 oldestSeq 必须为 null 且 hasMoreBefore 必须为 false`);
  } else {
    if (events[events.length - 1].seq !== latestSeq) fail(`${label}: snapshot 最后一条事件 seq 必须等于 latestSeq`);
    if (oldestSeq !== events[0].seq) fail(`${label}: oldestSeq 必须等于首条事件 seq`);
    if (hasMoreBefore !== (oldestSeq > 1)) fail(`${label}: hasMoreBefore 必须等于 oldestSeq > 1`);
    if (events.length > 200) fail(`${label}: snapshot 事件数超过 200`);
  }
}

function checkEventsPage(label, data) {
  const { events, latestSeq, hasMoreBefore } = data;
  checkContiguousSeq(label, events);
  if (events.length === 0) {
    if (hasMoreBefore !== false) fail(`${label}: events 为空时 hasMoreBefore 必须为 false`);
  } else {
    if (events[events.length - 1].seq > latestSeq) fail(`${label}: 返回事件的 seq 不能大于 latestSeq`);
    if (hasMoreBefore !== (events[0].seq > 1)) fail(`${label}: hasMoreBefore 必须等于首条事件 seq > 1`);
  }
}

// ---------- 执行校验 ----------
const manifestFile = path.join(fixturesDir, "manifest.json");
const manifest = readJson(manifestFile);
const validCount = { ok: 0, total: 0 };
const invalidCount = { ok: 0, total: 0 };

if (manifest) {
  if (manifest.protocolVersion !== 1) fail("manifest.json: protocolVersion 必须为 1");
  if (!Array.isArray(manifest.cases)) fail("manifest.json: cases 必须是数组");
  const cases = Array.isArray(manifest.cases) ? manifest.cases : [];
  const covered = new Set();
  const fixtureData = new Map();

  for (const item of cases) {
    const label = item && typeof item.file === "string" ? item.file : JSON.stringify(item);
    if (!item || typeof item.file !== "string" || typeof item.schema !== "string" || typeof item.valid !== "boolean") {
      fail(`manifest.json: 非法条目 ${label}`);
      continue;
    }
    if (covered.has(item.file)) fail(`manifest.json: 重复条目 ${item.file}`);
    covered.add(item.file);
    const [schemaFile, pointer] = item.schema.split("#");
    const schemaId = schemaIds.get(schemaFile);
    if (!schemaId || !pointer) { fail(`${label}: 无法解析 schema 引用 ${item.schema}`); continue; }
    const data = readJson(path.join(fixturesDir, item.file));
    if (data === undefined) continue;
    fixtureData.set(item.file, data);
    let validate;
    try {
      validate = ajv.compile({ $ref: `${schemaId}#${pointer}` });
    } catch (error) {
      fail(`${label}: 编译 schema 引用失败（${error.message}）`);
      continue;
    }
    const ok = validate(data);
    if (item.valid) {
      validCount.total += 1;
      if (!ok) {
        const detail = (validate.errors || []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
        fail(`${label}: 有效 fixture 未通过 ${item.schema} → ${detail}`);
      } else validCount.ok += 1;
    } else {
      invalidCount.total += 1;
      if (ok) fail(`${label}: 无效 fixture 意外通过了 ${item.schema}`);
      else invalidCount.ok += 1;
    }
  }

  // manifest 必须覆盖 fixtures/v1 下所有 JSON（manifest.json 自身除外）
  const onDisk = listJson(fixturesDir).filter((name) => name !== "manifest.json");
  for (const name of onDisk) if (!covered.has(name)) fail(`fixtures/v1/${name}: 未在 manifest.json 中登记`);
  for (const name of covered) if (!onDisk.includes(name)) fail(`${name}: manifest 登记的文件不存在`);

  // 跨 fixture 语义校验（针对默认 build：info.json / options.json / snapshot.json 等）
  const options = fixtureData.get("options.json");
  const info = fixtureData.get("info.json");
  const snapshot = fixtureData.get("snapshot.json");
  const settingsResponse = fixtureData.get("settings-response.json");
  const settingsPatch = fixtureData.get("settings-patch.json");
  const messageRequest = fixtureData.get("message-request.json");
  const sessionsPage = fixtureData.get("sessions-page.json");
  const wsSubscribed = fixtureData.get("ws-subscribed.json");
  const wsResync = fixtureData.get("ws-resync-required.json");
  const wsEvent = fixtureData.get("ws-event.json");

  if (options) checkOptions("options.json", options);
  if (options && info) {
    const c = info.capabilities;
    const anyReasoning = options.models.options.some((m) => m.reasoning.supported);
    if (c.models !== options.models.supported) fail("info.json: capabilities.models 与 options.models.supported 不一致");
    if (c.reasoning !== anyReasoning) fail("info.json: capabilities.reasoning 与 options.json 中是否存在支持推理等级的模型不一致");
    if (c.team !== options.team.supported) fail("info.json: capabilities.team 与 options.team.supported 不一致");
    if (c.teamParallelLimit !== options.team.parallelLimit.supported) fail("info.json: capabilities.teamParallelLimit 与 options.team.parallelLimit.supported 不一致");
  }
  if (snapshot) {
    checkSnapshot("snapshot.json", snapshot);
    if (options) checkSettings("snapshot.json", snapshot.settings, options);
    if (snapshot.events.length > 0) {
      if (snapshot.session.updatedAt < snapshot.events[snapshot.events.length - 1].ts) fail("snapshot.json: session.updatedAt 早于最后一条事件时间");
      if (snapshot.session.updatedAt < snapshot.session.createdAt) fail("snapshot.json: session.updatedAt 早于 createdAt");
    }
  }
  if (options && settingsResponse) checkSettings("settings-response.json", settingsResponse.settings, options);
  if (options && settingsPatch && snapshot) {
    // 按规范解析 PATCH 后的最终状态：改模型且未给 reasoning → 新模型默认；reasoning=null → 当前模型默认；
    // teamMaxParallel=null → parallelLimit.default（不支持时保持 null）。
    const resulting = { ...snapshot.settings, ...settingsPatch };
    let resolvedModelId = resulting.modelId;
    // 传入与当前相同的 modelId 视为未变更：未给 reasoning 时保留当前 reasoning（不重置为新模型默认）。
    const modelChanged = settingsPatch.modelId !== undefined && settingsPatch.modelId !== snapshot.settings.modelId;
    if (settingsPatch.modelId !== undefined) {
      if (!options.models.options.some((m) => m.id === settingsPatch.modelId)) fail("settings-patch.json: modelId 不在 options.models 中");
      else if (modelChanged && !("reasoning" in settingsPatch)) {
        const m = options.models.options.find((x) => x.id === settingsPatch.modelId);
        resulting.reasoning = m.reasoning.supported ? m.reasoning.defaultOptionId : null;
      }
    }
    const currentModel = options.models.options.find((m) => m.id === resolvedModelId);
    if (currentModel && settingsPatch.reasoning === null) {
      resulting.reasoning = currentModel.reasoning.supported ? currentModel.reasoning.defaultOptionId : null;
    }
    if (settingsPatch.teamMaxParallel === null) {
      const p = options.team.parallelLimit;
      resulting.teamMaxParallel = p.supported ? p.default : null;
    }
    checkSettings("settings-patch.json（应用后的期望状态）", resulting, options);
  }
  if (messageRequest) {
    if (messageRequest.text.trim().length === 0) fail("message-request.json: text 去除首尾空白后不能为空");
    if ([...messageRequest.text].length > 16384) fail("message-request.json: text 超过 16384 个 Unicode 码点");
  }
  if (sessionsPage) {
    const ids = new Set(sessionsPage.items.map((s) => s.id));
    if (ids.size !== sessionsPage.items.length) fail("sessions-page.json: 会话 id 重复");
    for (const s of sessionsPage.items) if (s.updatedAt < s.createdAt) fail(`sessions-page.json: 会话 ${s.id} 的 updatedAt 早于 createdAt`);
  }
  if (wsSubscribed && wsSubscribed.latestSeq < wsSubscribed.afterSeq) fail("ws-subscribed.json: latestSeq 不能小于 afterSeq");
  if (wsResync) {
    if (wsResync.reason === "seq_ahead") { if (wsResync.afterSeq <= wsResync.latestSeq) fail("ws-resync-required.json: seq_ahead 时 afterSeq 必须大于 latestSeq"); }
    else if (wsResync.afterSeq > wsResync.latestSeq) fail("ws-resync-required.json: 非 seq_ahead 时 afterSeq 不能大于 latestSeq");
  }
  if (wsEvent) checkContiguousSeq("ws-event.json", [wsEvent.event]);
  if (fixtureData.get("events-page.json")) checkEventsPage("events-page.json", fixtureData.get("events-page.json"));
  if (fixtureData.get("events-page-before.json")) checkEventsPage("events-page-before.json", fixtureData.get("events-page-before.json"));
  if (fixtureData.get("options-unsupported.json")) checkOptions("options-unsupported.json", fixtureData.get("options-unsupported.json"));
}

if (failures.length > 0) {
  console.error(`契约校验失败（${failures.length} 项）：`);
  for (const message of failures) console.error(`- ${message}`);
  process.exit(1);
}
console.log(`契约校验通过：${validCount.ok}/${validCount.total} 个 valid fixtures 通过 schema 与语义检查；${invalidCount.ok}/${invalidCount.total} 个 invalid fixtures 被正确拒绝；manifest 覆盖全部 fixture 文件。`);
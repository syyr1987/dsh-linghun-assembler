// 把握探针测试（2026-12-07）
//
// 只测「不配置时的退化行为」——这是既有部署最依赖的一条：
// 没填 baseURL/apiKey/model 就必须返回 null，让 index.js 整段跳过，
// 行为一字不变。真调用测试要 API key，放在集成侧，不塞进单测。

import { test } from "node:test";
import assert from "node:assert";
import { probeConfidence } from "../team/confidence.js";

test("confidence：全空配置返回 null", async () => {
  assert.equal(await probeConfidence({}), null);
});

test("confidence：只给 baseURL 返回 null", async () => {
  assert.equal(await probeConfidence({ baseURL: "https://api.deepseek.com/v1" }), null);
});

test("confidence：缺 model 返回 null", async () => {
  assert.equal(
    await probeConfidence({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "sk-test",
    }),
    null,
  );
});

test("confidence：缺 apiKey 返回 null", async () => {
  assert.equal(
    await probeConfidence({
      baseURL: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    }),
    null,
  );
});

test("confidence：配置齐全但端点不可达 → ok:false 而非抛错", async () => {
  const r = await probeConfidence({
    baseURL: "http://127.0.0.1:9/v1",
    apiKey: "sk-test",
    model: "deepseek-chat",
    question: "q",
    material: "m",
    timeoutMs: 1500,
  });
  assert.ok(r, "应返回对象而非 null");
  assert.equal(r.ok, false);
  assert.ok(r.err, "应带错误信息");
  assert.equal(r.p, null, "拿不到把握时 p 必须是 null，不能猜");
});

// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CreatorTaskLog } from "../src/client/components/CreatorTaskLog";
import type { CreatorTaskList } from "../src/server/vault/index";

it("filters whole batches, searches within successes and updates retries in place", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const run = vi.fn();
  const onTools = vi.fn();
  const batch = "b".repeat(32);
  const tasks: CreatorTaskList = {
    tasks: Array.from({length: 102}, (_, id) => ({
      id, kind:"sync", target:String(id), title:"Artist " + id, state:id===1 ? "failed" : "completed",
      updated:Date.now(), detail:id===1 ? "网络连接超时" : "新增 1 张", batch:id ? batch : null, scheduled:id ? 1 : null,
    })),
    plans:[], progress:undefined, parallelism:2, window:{start:0,end:0},
    defaults:{format:"webp",quality:80,effort:4,minBytes:0,minSaving:0,replace:false},
  };
  const click = (name:string) => act(() => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent===name);
    expect(button).toBeDefined();
    button!.click();
  });
  try {
    const render = (scope:"全部"|"失败"="全部",filter="")=>act(()=>root.render(createElement(CreatorTaskLog, {
      names:new Map(),profileId:"test",mediaAccess:null,tasks,busy:false,scope,filter,select:vi.fn(),run,onTools,
    })));
    render();
    expect(host.querySelectorAll(".sc-record")).toHaveLength(1);
    expect(host.querySelector(".batch-legacy")?.hasAttribute("open")).toBe(false);
    expect(host.querySelector(".sc-avatar")).toBeNull();
    expect(host.textContent).toContain("新增 100 张");
    render("失败","artist 101");
    expect(host.querySelector("[data-match=true]")?.textContent).toContain("Artist 101");
    expect(host.textContent).toContain("101 位画师");
    expect(host.textContent).toContain("网络连接超时");
    render("失败");
    expect(host.textContent).toContain("部分失败");
    expect(host.querySelector(".batch-legacy")).toBeNull();
    click("重试失败 1 项");
    expect(run).toHaveBeenCalledWith("resume",{batch});
    render();
    const card = host.querySelector(".sync-batch")!;
    act(()=>card.querySelector("button")!.click());
    expect(card.querySelectorAll(".sync-batch-item")).toHaveLength(1);
    expect(card.textContent).not.toContain("检查工具");
    tasks.tasks[1].detail = "未找到 gallery-dl 下载组件";
    render();
    click("检查工具");
    expect(onTools).toHaveBeenCalledWith(1, "Artist 1");
    click("重试");
    expect(run).toHaveBeenCalledWith("resume",{id:1});
    tasks.tasks[1].state="running";
    render();
    expect(card.textContent).toContain("进行中 · 100/101");
    expect(card.querySelector(".batch-meter")).toBeTruthy();
    Object.assign(tasks.tasks[1],{state:"completed",detail:"新增 2 张"});
    render();
    expect(host.querySelector(".sync-batch")).toBe(card);
    expect(card.querySelector(".batch-meter")).toBeNull();
    expect(card.textContent).toContain("已完成");
    expect(card.textContent).toContain("新增 102 张");
    render("失败");
    expect(host.querySelector(".sync-batch")).toBeNull();
    tasks.tasks=tasks.tasks.slice(1,3);
    for(const task of tasks.tasks) task.state="failed";
    render("失败");
    expect(host.textContent).toContain("重试失败 2 项");
    for (const task of tasks.tasks) Object.assign(task,{state:"paused",blockedProvider:"gelbooru",
      retryAt:Date.now()+30000,retryLimit:8,detail:"Gelbooru · 网络连接超时"});
    render();
    expect(host.querySelectorAll(".source-hold")).toHaveLength(1);
    expect(host.textContent).toContain("秒后自动重试");
    expect(host.textContent).toContain("下载并发 8 → 1");
    click("立即重试");
    expect(run).toHaveBeenCalledWith("resume",{batch,provider:"gelbooru"});
    click("暂停");
    expect(run).toHaveBeenCalledWith("pause",{batch,provider:"gelbooru"});
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

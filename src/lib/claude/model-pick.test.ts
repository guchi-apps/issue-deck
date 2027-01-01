import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildModelPickPrompt,
  buildModelPickQuestions,
  buildModelPickState,
  excerptForPick,
  parseModelPick,
  pickModelByJev,
  pickModelByRule,
  type ModelPickInput,
} from "@/lib/claude/model-pick";

function input(overrides: Partial<ModelPickInput> = {}): ModelPickInput {
  return {
    title: "ボタンの文言を直す",
    body: "「保存」を「更新」にする。",
    labels: ["51.improvement"],
    commentCount: 0,
    ...overrides,
  };
}

describe("parseModelPick", () => {
  it("JSONからモデルと理由を取り出す", () => {
    expect(parseModelPick('{"model":"opus","reason":"調査が要るためです。"}')).toEqual({
      model: "opus",
      reason: "調査が要るためです。",
    });
  });

  it("コードフェンスで囲まれていても読む", () => {
    expect(parseModelPick('```json\n{"model":"opus","reason":"調査が要るためです。"}\n```')?.model).toBe(
      "opus",
    );
  });

  // 候補に無いモデルを通すと、APIが400で断るか、知らないモデルで起動しようとする
  it("候補に無いモデルは採らない", () => {
    expect(parseModelPick('{"model":"gpt-5.6-sol","reason":"速いためです。"}')).toBeNull();
    expect(parseModelPick('{"model":"auto","reason":"任せます。"}')).toBeNull();
  });

  // 文言変更・配置変更などの簡単な作業に限って候補に入れる（#6360）
  it("haikuを採る", () => {
    expect(parseModelPick('{"model":"haiku","reason":"文言だけの変更です。"}')?.model).toBe("haiku");
  });

  it("JSONとして読めなければnull", () => {
    expect(parseModelPick("Opusがよいと思います")).toBeNull();
  });

  // 理由が無いだけで捨てると、選べたのにルールへ倒れることになる
  it("理由が無くてもモデルが読めれば採る", () => {
    expect(parseModelPick('{"model":"sonnet"}')).toEqual({ model: "sonnet", reason: "" });
  });
});

describe("pickModelByRule", () => {
  // #4106。ラベル・本文の長さ・コメント数だけでは昇格しない
  it("bug・investigation・plan-requiredのラベルだけでは昇格しない", () => {
    expect(pickModelByRule(input({ labels: ["30.bug"] })).model).toBe("sonnet");
    expect(pickModelByRule(input({ labels: ["40.investigation"] })).model).toBe("sonnet");
    expect(pickModelByRule(input({ labels: ["21.plan-required"] })).model).toBe("sonnet");
  });

  it("長い本文・多数のコメントだけでは昇格しない", () => {
    expect(pickModelByRule(input({ body: "あ".repeat(2000) })).model).toBe("sonnet");
    expect(pickModelByRule(input({ commentCount: 30 })).model).toBe("sonnet");
  });

  it("修正方法が明確な不具合・仕様が決まった新規画面は通常の実装（Sonnet）", () => {
    expect(
      pickModelByRule(
        input({ labels: ["30.bug"], body: "保存ボタンのonClickでidを渡し忘れている。引数を足して直す。" }),
      ).model,
    ).toBe("sonnet");
    expect(
      pickModelByRule(
        input({ title: "設定画面を新規追加", labels: ["50.design"], body: "左メニュー配下に一覧と編集フォームを置く。レイアウトは添付のとおり。" }),
      ).model,
    ).toBe("sonnet");
  });

  it("本文に未解決の判断（原因の切り分け・案の比較）があればOpus", () => {
    expect(pickModelByRule(input({ body: "原因が不明で、再現しない日がある。" })).model).toBe("opus");
    expect(pickModelByRule(input({ body: "導線は複数案があり、どちらにするか決まっていない。" })).model).toBe(
      "opus",
    );
  });

  // ルールはHaikuへ倒さない（#6360。Haikuは判定が出せたときだけ）。既定はSonnet（#4946）
  it("短く書かれた改善はSonnet", () => {
    expect(pickModelByRule(input()).model).toBe("sonnet");
  });

  it("判断が付かなければSonnet", () => {
    expect(pickModelByRule(input({ labels: [], body: "a".repeat(400) })).model).toBe("sonnet");
  });

  it("文書の更新は長さに関わらずSonnet", () => {
    expect(
      pickModelByRule(input({ labels: ["60.documentation"], body: "READMEの誤字を直す。" })).model,
    ).toBe("sonnet");
    expect(
      pickModelByRule(input({ labels: ["60.documentation"], body: "あ".repeat(500) })).model,
    ).toBe("sonnet");
  });

  // AIが落ちている間ずっと一番高いモデルで走らないよう、ここでFableは選ばない
  it("ルールではFableを選ばない", () => {
    const models = [
      pickModelByRule(input({ labels: ["30.bug"], body: "原因が不明。" + "a".repeat(2000) })).model,
      pickModelByRule(input({ labels: ["21.plan-required"] })).model,
      pickModelByRule(input({ labels: [] })).model,
    ];
    expect(models).not.toContain("fable");
  });

  it("理由を必ず添える（画面がそのまま出す）", () => {
    expect(pickModelByRule(input()).reason.length).toBeGreaterThan(0);
  });
});

describe("excerptForPick（#4106）", () => {
  it("上限以内ならそのまま", () => {
    expect(excerptForPick("短い  本文", 100)).toBe("短い 本文");
  });

  // 先頭だけを切ると、後半の決定事項が落ちて未決定に見える
  it("切り詰めても後半の決定事項の節を残す", () => {
    const text = `## 背景\n${"あ".repeat(1500)}\n## 決定事項\nレイアウトは左右2カラムに確定。既存の一覧部品を使う。`;
    const excerpt = excerptForPick(text, 1200);
    expect(excerpt).toContain("レイアウトは左右2カラムに確定");
    expect(excerpt.length).toBeLessThan(1300);
  });

  it("決定事項が無い長文は先頭と末尾を残す", () => {
    const excerpt = excerptForPick(`始まり${"い".repeat(3000)}終わり`, 1200);
    expect(excerpt).toContain("始まり");
    expect(excerpt).toContain("終わり");
  });
});

describe("buildModelPickPrompt", () => {
  it("タイトル・ラベル・本文を載せる", () => {
    const prompt = buildModelPickPrompt(input({ labels: ["51.improvement", "11.local"] }));
    expect(prompt).toContain("ボタンの文言を直す");
    expect(prompt).toContain("51.improvement, 11.local");
    expect(prompt).toContain("「保存」を「更新」にする。");
  });

  it("承認済みの計画があれば材料に含める", () => {
    const prompt = buildModelPickPrompt(input({ planComment: "## 要約\n直します" }));
    expect(prompt).toContain("# 承認済みの計画");
    expect(prompt).toContain("直します");
  });

  it("計画が無ければその見出しごと出さない", () => {
    expect(buildModelPickPrompt(input())).not.toContain("# 承認済みの計画");
  });

  // #4106。新規画面・設計という名称では昇格させず、未解決の判断で選ぶ
  it("名称ではなく未解決の判断で選ぶ基準として書く", () => {
    const prompt = buildModelPickPrompt(input());
    expect(prompt).toContain("未解決の判断とリスク");
    expect(prompt).toMatch(/`sonnet`:.*仕様が決まった新規画面/);
    expect(prompt).toMatch(/`opus`:.*複雑な計画や設計/);
    expect(prompt).toContain("迷ったら`sonnet`にしてください");
    expect(prompt).not.toMatch(/`opus`:.*新しい画面・UIを設計/);
    expect(prompt).toContain("解決済みの設計課題を難しさへ加算せず");
  });

  // #4831・#4946。見た目だけの変更・計画で変更点が決まった作業はSonnet、大きなデザイン変更はOpus
  it("ロジックに関わらない見た目の変更と詳細な計画のある作業をSonnetへ振る基準として書く", () => {
    const prompt = buildModelPickPrompt(input());
    expect(prompt).toMatch(/`sonnet`:.*ロジックに関わらないデザイン・見た目の変更/);
    expect(prompt).toMatch(/`sonnet`:.*計画に変更点が具体的に書かれた作業/);
    expect(prompt).toMatch(/`opus`:.*大きなデザイン変更/);
    expect(prompt).toContain("画面全体の見た目・デザインシステム・全体のレイアウトに関わる");
  });

  // 本文が無いIssueでも判定は走る（タイトルとラベルだけで選ぶ）
  it("本文が空でも組み立てられる", () => {
    expect(buildModelPickPrompt(input({ body: "" }))).toContain("（本文なし）");
  });
});

// #3192。Codexの「おまかせ」。判定を行うのはどちらもアプリ内AIで、変わるのは候補・プロンプト・ルール
describe("Codexの候補（#3192）", () => {
  it("Codexの応答からはCodexの候補だけを採る", () => {
    expect(parseModelPick('{"model":"gpt-6.2-astra","reason":"設計が必要なためです。"}', "codex")).toEqual({
      model: "gpt-6.2-astra",
      reason: "設計が必要なためです。",
    });
    expect(parseModelPick('{"model":"gpt-6.2-sol","reason":"調査が要るためです。"}', "codex")).toEqual({
      model: "gpt-6.2-sol",
      reason: "調査が要るためです。",
    });
    expect(parseModelPick('{"model":"gpt-6-luna","reason":"軽い修正のためです。"}', "codex")?.model).toBe(
      "gpt-6-luna",
    );
  });

  // Codexの欄にClaudeのモデルが紛れると、`-m opus`で起動しようとして落ちる
  it("Claudeの候補・旧世代・autoはCodexでは採らない", () => {
    expect(parseModelPick('{"model":"opus","reason":"x"}', "codex")).toBeNull();
    expect(parseModelPick('{"model":"gpt-5.5","reason":"x"}', "codex")).toBeNull();
    expect(parseModelPick('{"model":"auto","reason":"x"}', "codex")).toBeNull();
    // 逆に、Claudeの欄でCodexのモデルは採らない（従来どおり）
    expect(parseModelPick('{"model":"gpt-6.2-sol","reason":"x"}', "claude")).toBeNull();
  });

  it("プロンプトはCodexとCodexの候補を案内する", () => {
    const prompt = buildModelPickPrompt(input(), "codex");
    expect(prompt).toContain("Codex");
    expect(prompt).toContain("gpt-6.2-astra");
    expect(prompt).toContain("gpt-6.2-sol");
    expect(prompt).toContain("gpt-6.1-terra");
    expect(prompt).toContain("gpt-6-luna");
    expect(prompt).not.toContain("`opus`");
    expect(prompt).toContain("ボタンの文言を直す");
  });

  it("agentを省略したプロンプトはClaude Codeのまま", () => {
    const prompt = buildModelPickPrompt(input());
    expect(prompt).toContain("Claude Code");
    expect(prompt).toContain("`fable`");
    expect(prompt).not.toContain("gpt-5.6");
  });

  describe("ルール", () => {
    it("ラベル・長さ・コメント数だけではSolへ昇格しない（#4106）", () => {
      for (const overrides of [
        { labels: ["52.bug"] },
        { labels: ["21.plan-required"] },
        { body: "あ".repeat(800) },
        { commentCount: 10 },
      ]) {
        expect(pickModelByRule(input(overrides), "codex").model).toBe("gpt-6.1-terra");
      }
    });

    it("未解決の判断が書かれていればSol", () => {
      expect(
        pickModelByRule(input({ body: "原因が不明で切り分けが必要。" }), "codex").model,
      ).toBe("gpt-6.2-sol");
    });

    it("文書だけの短い更新はLuna", () => {
      expect(pickModelByRule(input({ labels: ["60.documentation"] }), "codex").model).toBe(
        "gpt-6-luna",
      );
    });

    it("迷ったらTerra。理由は必ず添える", () => {
      const picked = pickModelByRule(input(), "codex");
      expect(picked.model).toBe("gpt-6.1-terra");
      expect(picked.reason.length).toBeGreaterThan(0);
    });

    it("agentを省略した判定は従来どおりClaudeの候補", () => {
      expect(pickModelByRule(input({ body: "原因が不明。" })).model).toBe("opus");
    });
  });
});

describe("buildModelPickState / buildModelPickQuestions", () => {
  it("Jevへは文章ではなくJSONで材料を渡す", () => {
    const state = buildModelPickState(input({ labels: ["51.improvement"], planComment: "直します" }));
    expect(state).toMatchObject({
      タイトル: "ボタンの文言を直す",
      ラベル: ["51.improvement"],
      コメント数: 0,
      承認済みの計画: "直します",
    });
  });

  it("計画が無ければその項目を入れない", () => {
    expect(buildModelPickState(input())).not.toHaveProperty("承認済みの計画");
  });

  // 候補の綴りがずれると、返ってきた答えを候補集合で弾いてしまう
  it("選択肢はジョブへ積めるモデル名そのものにする", () => {
    const questions = buildModelPickQuestions();
    expect(questions.model.type).toBe("choice");
    expect(Object.keys((questions.model as { criteria: Record<string, unknown> }).criteria)).toEqual([
      "haiku",
      "sonnet",
      "opus",
      "fable",
    ]);
  });

  it("Jevの基準でも通常の実装はSonnet、複雑な計画・設計はOpusとして書く（#4106・#4831・#4946）", () => {
    const { criteria, instructions } = buildModelPickQuestions().model as {
      criteria: Record<string, string>;
      instructions: string;
    };
    expect(criteria.sonnet).toContain("ロジックを伴う通常の実装");
    expect(criteria.sonnet).toContain("仕様が決まった新規画面");
    expect(criteria.sonnet).toContain("ロジックに関わらないデザイン・見た目の変更");
    expect(criteria.sonnet).toContain("変更点が具体的に書かれた作業");
    expect(criteria.opus).toContain("複雑な計画や設計");
    expect(criteria.opus).toContain("大きなデザイン変更");
    expect(criteria.opus).toContain("比較判断");
    expect(instructions).toContain("ロジックに関わらないデザイン・見た目の変更");
    expect(instructions).toContain("迷ったらsonnetにしてください");
    expect(criteria.opus).not.toContain("新しい画面・UIを設計");
    expect(instructions).toContain("未解決の判断とリスク");
    expect(instructions).toContain("解決済みの設計課題を難しさへ加算せず");
  });

  it("Codexの基準も同じ方針で書く（#4106）", () => {
    const { criteria } = buildModelPickQuestions("codex").model as {
      criteria: Record<string, string>;
    };
    expect(criteria["gpt-6.1-terra"]).toContain("仕様が決まった新規画面");
    expect(criteria["gpt-6.2-sol"]).toContain("未確定のUI/UXの比較判断");
    expect(buildModelPickPrompt(input(), "codex")).toContain("未解決の判断とリスク");
  });

  // 難しさ・調査の要否はモデルの選択に使っておらず、画面にも出さなくなった（#3255）
  it("聞くのはモデルと推論の強さの2問にする", () => {
    expect(Object.keys(buildModelPickQuestions())).toEqual(["model", "effort"]);
    expect(Object.keys(buildModelPickQuestions("codex"))).toEqual(["model", "effort"]);
  });

  // Codexの欄でClaudeの候補を出すと、`-m opus`で起動しようとして落ちる（#3192と同じ理由）
  it("Codexの選択肢はCodexのモデル名にする", () => {
    const questions = buildModelPickQuestions("codex");
    expect(Object.keys((questions.model as { criteria: Record<string, unknown> }).criteria)).toEqual([
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "gpt-6-luna",
    ]);
    expect(JSON.stringify(questions.model)).toContain("Codex");
  });
});

function jevResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("pickModelByJev", () => {
  beforeEach(() => {
    process.env.TYPESAFE_API_KEY = "test-key";
  });

  afterEach(() => {
    delete process.env.TYPESAFE_API_KEY;
    vi.unstubAllGlobals();
  });

  it("選んだモデルと確率を返す。理由は空で、確信度は返さない", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jevResponse({
          model: "jev-1.13.0",
          answers: {
            model: {
              type: "choice",
              choice: "opus",
              confidence: 0.82,
              probabilities: { opus: 0.82, sonnet: 0.15, fable: 0.03 },
            },
          },
          usage: { input_tokens: 400, output_tokens: 0 },
        }),
      ),
    );

    expect(await pickModelByJev(input())).toEqual({
      model: "opus",
      reason: "",
      source: "jev",
      probabilities: { opus: 0.82, sonnet: 0.15, fable: 0.03 },
    });
  });

  it("確率が欠けていてもモデルさえ読めれば採用する", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jevResponse({
          model: "jev-1.13.0",
          answers: { model: { type: "choice", choice: "sonnet", confidence: 0.6 } },
        }),
      ),
    );

    const result = await pickModelByJev(input());
    expect(result?.model).toBe("sonnet");
    expect(result?.probabilities).toBeUndefined();
  });

  // 候補外は構造上返らないはずだが、返ってきたら採らずに呼び出し元へ倒させる
  it("候補に無いモデル・答えの型違い・呼び出しの失敗はnull", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jevResponse({ answers: { model: { type: "choice", choice: "gpt-6-luna", confidence: 1 } } }),
      ),
    );
    expect(await pickModelByJev(input())).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jevResponse({ answers: { model: { type: "noul", noul: 0.5 } } })),
    );
    expect(await pickModelByJev(input())).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jevResponse({ error: "x" }, 500)));
    expect(await pickModelByJev(input())).toBeNull();
  });

  it("Codexを指定するとCodexのモデルと確率を返す", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jevResponse({
          model: "jev-1.13.0",
          answers: {
            model: {
              type: "choice",
              choice: "gpt-6.2-sol",
              confidence: 0.7,
              // 候補に無いラベル（Claude側のモデル）が混じっても捨てる
              probabilities: { "gpt-6.2-sol": 0.7, "gpt-6.1-terra": 0.3, opus: 0.9 },
            },
          },
        }),
      ),
    );

    const result = await pickModelByJev(input(), "codex");
    expect(result?.model).toBe("gpt-6.2-sol");
    expect(result?.probabilities).toEqual({ "gpt-6.2-sol": 0.7, "gpt-6.1-terra": 0.3 });
  });

  // Claudeの欄でCodexのモデルが返ってきても採らない（逆も同じ）
  it("エージェントの候補外は採らない", async () => {
    // 応答の本体は1度しか読めないため、呼び出しごとに作り直す
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jevResponse({
          answers: { model: { type: "choice", choice: "gpt-6.2-sol", confidence: 1 } },
        }),
      ),
    );
    expect(await pickModelByJev(input())).toBeNull();
    expect(await pickModelByJev(input(), "codex")).not.toBeNull();
  });

  it("APIキーが無ければnull（呼び出し元がアプリ内AIへ倒す）", async () => {
    delete process.env.TYPESAFE_API_KEY;
    expect(await pickModelByJev(input())).toBeNull();
  });
});

// 経緯: haikuは以前、auto mode（--permission-mode auto）で書き込みが拒否されるため候補から外していた
// （#2756・https://github.com/anthropics/claude-code/issues/43235）。Haiku 5.5はauto modeに対応し、
// 人が選んで起動する経路（#6315）と「おまかせ」が選んだ場合は同じ起動経路を通る
// （docs/multi-agent/prompts-and-models.md「Haikuは起動専用のモデルとして選べる」）。
// ただし過去の作業を使った比較でHaikuには不合格・難ありの結果があるため（同節「用途を絞る理由」）、
// 選ぶのは簡単な作業に限り、判定は迷ったらsonnetへ倒す。これとは別に、古いCLIのホストでは
// auto modeの書き込みが今も拒否されうる。
describe("haikuの扱い（#6360）", () => {
  it("文言変更でもルールはhaikuへ倒さない", () => {
    expect(pickModelByRule(input({ title: "文言を直す", body: "ボタンの文言を変更する" })).model).toBe("sonnet");
  });

  it("判定プロンプトにhaikuの基準が入り、迷ったらsonnetと書く", () => {
    const prompt = buildModelPickPrompt(input());
    expect(prompt).toContain("`haiku`");
    expect(prompt).toContain("迷ったら`sonnet`");
  });

  it("Jevがhaikuを選べる", async () => {
    process.env.TYPESAFE_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jevResponse({ answers: { model: { type: "choice", choice: "haiku", confidence: 1 } } }),
      ),
    );
    try {
      expect((await pickModelByJev(input()))?.model).toBe("haiku");
    } finally {
      delete process.env.TYPESAFE_API_KEY;
      vi.unstubAllGlobals();
    }
  });
});

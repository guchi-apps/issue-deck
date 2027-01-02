// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QuestionAnswerPanel } from "@/components/dashboard/question-answer-panel";
import type { DispatchStateHandle } from "@/hooks/use-dispatch-state";
import type {
  SessionQuestion,
  SessionQuestionRequestView,
} from "@/lib/dispatch/session-question-request";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import { findManualStepForQuestion } from "@/lib/manual-step-question";
import type { IssueLabel } from "@/types/issue";

const REPO = "guchi-apps/issue-deck";

const QUESTIONS: SessionQuestion[] = [
  {
    question: "認証方式はどれにしますか？",
    header: "認証",
    options: [
      { label: "Supabase Auth", description: "既存アプリと同じ" },
      { label: "NextAuth", description: "自由度が高い" },
    ],
    multiSelect: false,
  },
  {
    question: "どの画面に入れますか？",
    header: "対象画面",
    options: [
      { label: "Issue詳細（PC）", description: "計画パネルと同じ位置" },
      { label: "Issue詳細（スマホ）", description: "別コンポーネント" },
    ],
    multiSelect: true,
  },
];

function request(overrides: Partial<SessionQuestionRequestView> = {}): SessionQuestionRequestView {
  return {
    id: "req-1",
    repositoryFullName: REPO,
    issueNumber: 2189,
    hostName: "subpc",
    questions: QUESTIONS,
    context: null,
    answers: null,
    status: "WAITING",
    createdAt: new Date(Date.now() - 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 29 * 60 * 1000).toISOString(),
    decidedAt: null,
    delivered: false,
    ...overrides,
  };
}

function session(overrides: Partial<DispatchSessionView> = {}): DispatchSessionView {
  return {
    id: "session-1",
    host: "subpc",
    tmuxSessionName: "issue-deck-issue-2189",
    repositoryFullName: REPO,
    issueNumber: 2189,
    state: "ALIVE",
    activity: "WAITING_INPUT",
    ...overrides,
  } as DispatchSessionView;
}

function dispatchHandle(answerQuestion = vi.fn().mockResolvedValue({ ok: true })) {
  return { answerQuestion, isSubmitting: false } as unknown as DispatchStateHandle;
}

describe("QuestionAnswerPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it("質問文・選択肢とその説明・送る操作を出す", () => {
    render(
      <QuestionAnswerPanel request={request()} session={session()} dispatch={dispatchHandle()} />,
    );

    expect(screen.getByText("質問の回答を待っています")).toBeTruthy();
    expect(screen.getByText("認証方式はどれにしますか？")).toBeTruthy();
    // ラベルだけだと端末で見るより情報が減るので、説明文まで出す
    expect(screen.getByText("既存アプリと同じ")).toBeTruthy();
    expect(screen.getByText("複数選べます")).toBeTruthy();
    expect(screen.getByRole("button", { name: /回答を送る/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /端末・Remote Controlで答える/ })).toBeTruthy();
  });

  // 1問でも空だとツールの結果が「(no option selected)」になり、後から読めない
  it("全部の質問に答えるまで「回答を送る」は押せない", () => {
    render(
      <QuestionAnswerPanel request={request()} session={session()} dispatch={dispatchHandle()} />,
    );

    const send = screen.getByRole("button", { name: /回答を送る/ }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Supabase Auth/ }));
    expect((screen.getByRole("button", { name: /回答を送る/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: /Issue詳細（PC）/ }));
    expect((screen.getByRole("button", { name: /回答を送る/ }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  /**
   * #2341。ラベルを外すのはサーバー側だが、一覧のポーリングは10秒間隔なので、押した直後の
   * 画面には確認待ちのラベルとカードが残ったままになる。手元のIssueにも先に反映させる。
   */
  it("回答を送ると、確認待ちが解けたことを親へ伝える", async () => {
    const onCheckUserResolved = vi.fn();
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle()}
        onCheckUserResolved={onCheckUserResolved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Supabase Auth/ }));
    fireEvent.click(screen.getByRole("button", { name: /Issue詳細（PC）/ }));
    fireEvent.click(screen.getByRole("button", { name: /回答を送る/ }));

    await waitFor(() => expect(onCheckUserResolved).toHaveBeenCalledTimes(1));
  });

  // 端末で答えると言っただけで、人はまだ答えていない
  it("端末・Remote Controlで答える場合は伝えない", async () => {
    const onCheckUserResolved = vi.fn();
    const answerQuestion = vi.fn().mockResolvedValue({ ok: true });
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle(answerQuestion)}
        onCheckUserResolved={onCheckUserResolved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /端末・Remote Controlで答える/ }));
    await waitFor(() => expect(answerQuestion).toHaveBeenCalled());
    expect(onCheckUserResolved).not.toHaveBeenCalled();
  });

  it("単一選択は選び直しで入れ替わり、複数選択は足せる", async () => {
    const answerQuestion = vi.fn().mockResolvedValue({ ok: true });
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle(answerQuestion)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Supabase Auth/ }));
    fireEvent.click(screen.getByRole("button", { name: /NextAuth/ }));
    fireEvent.click(screen.getByRole("button", { name: /Issue詳細（PC）/ }));
    fireEvent.click(screen.getByRole("button", { name: /Issue詳細（スマホ）/ }));
    fireEvent.click(screen.getByRole("button", { name: /回答を送る/ }));

    await waitFor(() => expect(answerQuestion).toHaveBeenCalled());
    expect(answerQuestion.mock.calls[0][0]).toMatchObject({
      id: "req-1",
      decision: "answer",
      answers: [
        { question: "認証方式はどれにしますか？", options: ["NextAuth"] },
        {
          question: "どの画面に入れますか？",
          options: ["Issue詳細（PC）", "Issue詳細（スマホ）"],
        },
      ],
    });
  });

  it("「その他」に書いた文章も一緒に送る", async () => {
    const answerQuestion = vi.fn().mockResolvedValue({ ok: true });
    render(
      <QuestionAnswerPanel
        request={request({ questions: [QUESTIONS[0]] })}
        session={session()}
        dispatch={dispatchHandle(answerQuestion)}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/どれとも違うときは/), {
      target: { value: "自前で書く" },
    });
    fireEvent.click(screen.getByRole("button", { name: /回答を送る/ }));

    await waitFor(() => expect(answerQuestion).toHaveBeenCalled());
    expect(answerQuestion.mock.calls[0][0].answers[0]).toMatchObject({
      options: [],
      text: "自前で書く",
    });
  });

  it("送った直後は結果だけを出す", async () => {
    render(
      <QuestionAnswerPanel request={request()} session={session()} dispatch={dispatchHandle()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Supabase Auth/ }));
    fireEvent.click(screen.getByRole("button", { name: /Issue詳細（PC）/ }));
    fireEvent.click(screen.getByRole("button", { name: /回答を送る/ }));

    await waitFor(() => expect(screen.getByText(/回答を送りました/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: /回答を送る/ })).toBeNull();
  });

  it("待ち時間が切れた後は、端末で答えるよう案内する", () => {
    render(
      <QuestionAnswerPanel
        request={request({ status: "EXPIRED", decidedAt: new Date().toISOString() })}
        session={session()}
        dispatch={dispatchHandle()}
      />,
    );

    expect(screen.getByText(/端末に選択フォームを出しました/)).toBeTruthy();
  });

  /**
   * #2742。「上記の計画で実装を進めてよいですか？」の“上記”はコメント欄のずっと下にあり、
   * 読みに行くと選択肢が画面外へ出る（スマホで顕著）。畳んだ形で選択肢の上に置く。
   */
  it("前提のコメントを、役割・投稿時刻とともに畳んで出す", () => {
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle()}
        premise={{
          source: "comment",
          body: "## 要約\n\n**内訳を直せるようにする**",
          role: "planner",
          roleLabel: "計画ボット",
          createdAtLabel: "3分前",
        }}
      />,
    );

    expect(screen.getByText("この質問の前提")).toBeTruthy();
    expect(screen.getByText("計画ボット")).toBeTruthy();
    // コメントから選んだ前提は推定でしかない（#3569）。古いコメントが出ることがあると分かるようにする
    expect(screen.getByText("3分前のコメント（推定）")).toBeTruthy();
    expect(screen.getByText("内訳を直せるようにする")).toBeTruthy();
    // 開いたまま置くと選択肢が画面外へ出る。畳んだ状態から始める
    expect(screen.getByRole("button", { name: /全文を表示/ })).toBeTruthy();
  });

  /**
   * #3569。「上記のコードを実行します」の“上記”は端末に書いた本文で、Issueコメントには無い。
   * フックが転記から読んだ本文は、推定ではなく質問直前の発言として出す。
   */
  it("質問と同じ応答の本文を、質問直前の発言として出す", () => {
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle()}
        premise={{
          source: "session",
          body: "次のコマンドを実行します。\n\n```bash\npnpm prisma migrate deploy\n```",
          role: "implementer",
          roleLabel: "実装ボット",
          createdAtLabel: "",
        }}
      />,
    );

    expect(screen.getByText("この質問の前提")).toBeTruthy();
    expect(screen.getByText("質問直前の発言")).toBeTruthy();
    expect(screen.queryByText(/（推定）/)).toBeNull();
    expect(screen.getByText("pnpm prisma migrate deploy")).toBeTruthy();
  });

  it("前提にできるコメントが無ければカードごと出さない", () => {
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle()}
        premise={null}
      />,
    );

    expect(screen.queryByText("この質問の前提")).toBeNull();
  });

  // #2818・#5652: 質問文に埋め込まれたコマンドは、地の文から切り離した枠でまとめてコピーできる
  it("質問文に埋め込まれたコマンドを地の文から切り離し、実行先を添えて丸ごとコピーできる", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const questionWithCommand =
      "次の読み取り専用コマンドを実行してよいですか？ ```bash VPS\n" +
      "gh api repos/guchi-apps/aide/pulls/231 --jq '.number'\n" +
      "git fetch origin develop --quiet && git status\n" +
      "```";
    render(
      <QuestionAnswerPanel
        request={request({
          questions: [
            {
              question: questionWithCommand,
              header: "前提確認",
              options: [
                { label: "実行する", description: "" },
                { label: "ここで止める", description: "" },
              ],
              multiSelect: false,
            },
          ],
        })}
        session={session()}
        dispatch={dispatchHandle()}
      />,
    );

    // 地の文にはバッククォート・フェンスが残らない
    expect(screen.getByText("次の読み取り専用コマンドを実行してよいですか？")).toBeTruthy();
    expect(screen.queryByText(/```/)).toBeNull();

    expect(screen.getByText("VPSで実行")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "コマンドをコピー" }));
    expect(writeText).toHaveBeenCalledWith(
      "gh api repos/guchi-apps/aide/pulls/231 --jq '.number'\n" +
        "git fetch origin develop --quiet && git status",
    );
  });

  it("文中のインラインコードを残し、フェンスだけをコマンドの枠にする", () => {
    render(
      <QuestionAnswerPanel
        request={request({
          questions: [{
            question: "`git pull` / `git merge` を実行できないため、次を実行してください。 ```bash 手元\npwd\n```",
            header: "依頼",
            options: [{ label: "実行した", description: "" }],
            multiSelect: false,
          }],
        })}
        session={session()}
        dispatch={dispatchHandle()}
      />,
    );

    expect(screen.getByText("git pull").tagName).toBe("CODE");
    expect(screen.getByText("git merge").tagName).toBe("CODE");
    expect(screen.getAllByRole("button", { name: "コマンドをコピー" })).toHaveLength(1);
    expect(screen.getByText("手元の端末で実行")).toBeTruthy();
    expect(screen.queryByText("実行する端末の指定なし")).toBeNull();
  });

  it("セッションが終了していたら、届かないことを出して押させない", () => {
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session({ state: "EXITED" })}
        dispatch={dispatchHandle()}
      />,
    );

    expect(screen.getByText(/このセッションは終了しています/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /回答を送る/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});


/**
 * 手作業の手順カード（#2820）。**当てるところは`findManualStepForQuestion`のテストが見る**ので、
 * ここでは「渡したものが読める形で出るか」「渡さなければ出ないか」だけを見る。
 */
describe("QuestionAnswerPanel（手作業の手順）", () => {
  afterEach(() => {
    cleanup();
  });

  const MANUAL_STEP_LABELS: IssueLabel[] = [{ name: "71.manual-step", color: "d876e3", description: null }];

  const MANUAL_STEP_BODY = [
    "## 前提条件",
    "",
    "- 実行するデバイス: DeskMini（`ssh subpc`）",
    "- カレントディレクトリ: `~/apps/issue-deck`",
    "",
    "## やること",
    "",
    "- [ ] （VPS）`.env`に`GOOGLE_REFRESH_TOKEN`を追加してPM2を再起動する",
    "",
    "  ```bash",
    "  pm2 restart issue-deck",
    "  ```",
    "",
  ].join("\n");

  const MANUAL_STEP_QUESTIONS: SessionQuestion[] = [
    {
      question: "手順1「`.env`に`GOOGLE_REFRESH_TOKEN`を追加してPM2を再起動する」はVPSでの作業のため代行できません。実施されましたか？",
      header: "手順1",
      options: [
        { label: "実行した・次へ", description: "本文のチェックを付けて次へ進みます" },
        { label: "ここで止める", description: "ここで作業を中断します" },
      ],
      multiSelect: false,
    },
  ];

  function manualStepGuide() {
    return findManualStepForQuestion({
      labels: MANUAL_STEP_LABELS,
      body: MANUAL_STEP_BODY,
      questions: MANUAL_STEP_QUESTIONS,
    });
  }

  it("その手順の中身と、どこで実行するかを選択肢の上に出す", () => {
    render(
      <QuestionAnswerPanel
        request={request({ questions: MANUAL_STEP_QUESTIONS })}
        session={session()}
        dispatch={dispatchHandle()}
        manualStep={manualStepGuide()}
      />,
    );

    expect(screen.getByText("この手順でやること")).toBeTruthy();
    // 順番・進捗の表示は出さない（#4315）
    expect(screen.queryByText(/手順 \d+ \/ \d+/)).toBeNull();
    // 端末は手順の文頭の`（VPS）`から取る（`## 前提条件`の既定値はサブPC）
    expect(screen.getByText("VPS")).toBeTruthy();
    // 「手元で実行する」に接続・移動・コマンドが1行で出る（#4315）
    expect(screen.getByText(/手元で実行する/)).toBeTruthy();
    expect(screen.getByText("ssh subpc 'cd ~/apps/issue-deck && pm2 restart issue-deck'")).toBeTruthy();
  });

  // 自動で流すようになったぶん、止まった時点の位置が分からないまま答えることになる（#2830）
  it("ここまでの進み具合を手順カードの上に出す", () => {
    render(
      <QuestionAnswerPanel
        request={request({ questions: MANUAL_STEP_QUESTIONS })}
        session={session()}
        dispatch={dispatchHandle()}
        manualStep={manualStepGuide()}
      />,
    );

    expect(screen.getByText("最初の手順です")).toBeTruthy();
    // VPSの手順は#2901で代行できるようになったので、「あなたが実行」の内訳は出ない
    expect(screen.getByText("残り1件")).toBeTruthy();
    // 答えた後に何が起きるかまで出す（止まっているのは自動実行の途中）
    expect(screen.getByText(/これが最後の手順です/)).toBeTruthy();
  });

  it("手順に結び付かない質問ではカードごと出さない", () => {
    render(
      <QuestionAnswerPanel
        request={request()}
        session={session()}
        dispatch={dispatchHandle()}
        manualStep={null}
      />,
    );

    expect(screen.queryByText("この手順でやること")).toBeNull();
  });
});

"use client";

import type { LaunchEffort } from "@/lib/app-settings";
import type { ParentRunBadge } from "@/lib/parent-run/run";
import { useCallback, useEffect, useState } from "react";

import { fetchWithTimeout } from "@/lib/fetch-with-timeout";
import type { ClaudeLocalModel, CodexLocalModel, GeminiModel, JobClaudeModel } from "@/lib/app-settings";
import type { ModelPickRecord } from "@/lib/claude/model-pick-record";
import type {
  ActiveCommandPlanView,
  CommandApprovalDecision,
  CommandApprovalView,
} from "@/lib/dispatch/command-approval";
import {
  isActiveDispatchJobStatus,
  type DispatchAgent,
  type DispatchAgentPauseState,
  type DispatchHostView,
  type DispatchJobView,
} from "@/lib/dispatch/dispatch-job";
import type { DependencyWaitView } from "@/lib/dispatch/dependency-wait";
import type { SecretInputRequestView } from "@/lib/dispatch/secret-input";
import {
  EMPTY_DISPATCH_RELEASE_STATE,
  type DispatchReleaseState,
} from "@/lib/dispatch/release-activity-rows";
import type { SessionPlanRequestView } from "@/lib/dispatch/session-plan-request";
import type {
  SessionQuestionAnswerInput,
  SessionQuestionRequestView,
} from "@/lib/dispatch/session-question-request";
import type { RemoteSessionView } from "@/lib/dispatch/remote-session-rules";
import type { DispatchSessionView } from "@/lib/dispatch/session-state";
import type { ManualStepRunView } from "@/lib/manual-step-run-view";

import { clientErrorMessage } from "@/lib/client-error-message";
/**
 * サブPCへのディスパッチ（#1179）の状態を画面から見るためのフック（#1180）。
 *
 * `GET /api/dispatch`が返すのは「ホストの申告・未完了ジョブ・直近24時間の終了ジョブ・
 * 同時実行数」の一式で、起動先を選ばせる判断（応答しているか・そのリポジトリを実行できるか）と、
 * 積んだ後の状態表示の両方がこれ1本で足りる。
 *
 * **pull型なので、押してから起動が始まるまでに最大でポーリング間隔（既定30秒）かかる。**
 * その間に画面が何も変わらないと「押しても何も起きていない」ように見えるため、未完了ジョブが
 * ある間は短い間隔で取り直す。
 */

export type DispatchState = {
  hosts: DispatchHostView[];
  jobs: DispatchJobView[];
  /**
   * 起動後のtmuxセッション（#1217）。APIは以前から返していたが画面へ出していなかった。
   * Issueの実行先の解決（#1262・`resolveIssueExecutionTarget`）がこれを使う。
   */
  sessions: DispatchSessionView[];
  /**
   * 手作業アシスタントの自動実行（#1882）。**進めているのはサーバー**で、画面はこれを読んで
   * 進み具合を出すだけ。ダイアログを閉じても・ブラウザを閉じても実行は続く。
   */
  manualStepRuns: ManualStepRunView[];
  /**
   * 計画への返事待ち（#2061）。**待っている間セッションは止まっている**ので、押した結果が
   * 画面へ返るまでの間隔は短い方（`ACTIVE_POLL_INTERVAL_MS`）に寄せる。
   */
  planRequests: SessionPlanRequestView[];
  /**
   * 質問への回答待ち（#2189）。計画の返事待ちと同じ扱いで、**待っている間セッションは
   * 止まっている**ので短い方の間隔に寄せる。
   */
  questionRequests: SessionQuestionRequestView[];
  /**
   * 実装セッションの依存待ち（#4321）。**テストの差し込みや古い応答では欠けうる**ので、
   * 無ければ「待ちは無い」として読む。
   */
  dependencyWaits?: DependencyWaitView[];
  /** 手作業セッションのコマンドの承認待ち（#6678）。古い応答では欠けうる */
  commandApprovals?: CommandApprovalView[];
  /** まとめて承認した操作の一覧（#6760）。古い応答では欠けうる */
  commandPlans?: ActiveCommandPlanView[];
  /** 秘密値の入力の依頼（#6452）。値は含まない。古い応答では欠けうる */
  secretInputs?: SecretInputRequestView[];
  /** 親Issueの自動実行（#4536）の稼働中の印。古い応答では欠けうる */
  parentRuns?: ParentRunBadge[];
  /**
   * 要求者の稼働中のリモートセッション（#4836）。ホストカードに並べ、終了だけはここからも
   * 押せる（#4845。起動はリモートセッション画面が持つ）。古い応答では欠けうる
   */
  remoteSessions?: RemoteSessionView[];
  /** 進行中の本番リリース（#5830）。古い応答では欠けうる */
  releases?: DispatchReleaseState;
  concurrency: number;
  /** エージェント別の新規実行の一時停止状態（#2994） */
  agentPause: DispatchAgentPauseState;
};

/** 未完了ジョブがある間の取得間隔。押した直後の状態変化を追う */
const ACTIVE_POLL_INTERVAL_MS = 5_000;
/**
 * 何も動いていないときの取得間隔。
 *
 * **GitHub Actionsの実行状況ポーリング（`use-issues-workflow-running.ts`）と同じ20秒に
 * 揃えている**（#1439）。一覧のバッジの回転はActions側がこのフック、サブPC側がこちらの
 * セッションを材料にするため、間隔が違うと同じ「実行中」でも実行先によって反映の速さが変わる。
 * 叩き先は自前の`GET /api/dispatch`（DBの読み取りのみ）で、GitHub APIは消費しない。
 */
const IDLE_POLL_INTERVAL_MS = 20_000;

/**
 * 取得中の表示（アイコンの回転）を保つ下限（#1773）。
 *
 * **叩き先は自前の`GET /api/dispatch`（DBの読み取りのみ）で、数十msで返ることが多い。**
 * 素直に「取得している間だけ`true`」にすると、回転が1周もせずに消えて点滅にしか見えず、
 * 更新されたことの合図として読めない。
 */
const MIN_FETCHING_MS = 500;

function hasActiveJob(state: DispatchState | null): boolean {
  if (state === null) return false;
  // **走っている自動実行も「動いている」に数える**（#1882）。次の1件を積むのはサーバーで、
  // 積まれた瞬間は画面に何も無い（ジョブが現れるのは次の取得）。ここを数えないと、
  // 1件終わってから次が見えるまで最大20秒黙る
  // **数えるのは`RUNNING`だけで、`PAUSED`は数えない**（#2073）。止まっている間はサーバー側で
  // 何も進まないので速く取り直す意味が無く、`PAUSED`は人が手順を実行するまで無期限に残るため、
  // 数えると開いている画面すべてが5秒間隔のまま戻らなくなる。再開・中断を押したときは
  // `controlManualStepRun`が応答をその場で状態へ反映するので、押した本人の体感は変わらない
  // **テストの差し込みや古い応答では欠けうる**ので、無ければ「動いていない」として読む
  if (state.manualStepRuns?.some((run) => run.status === "RUNNING")) return true;
  // **計画の返事待ちも「動いている」に数える**（#2061）。押してからセッションが動き出す
  // までを追うのに20秒間隔では遅い（フックのポーリングは数秒間隔で回っている）
  if (state.planRequests?.some((request) => request.status === "WAITING")) return true;
  // 質問への回答待ちも同じ（#2189）
  if (state.questionRequests?.some((request) => request.status === "WAITING")) return true;
  // コマンドの承認待ちも同じ（#6678）。許可すると次の依頼がすぐ来ることがある
  if (state.commandApprovals?.some((approval) => approval.status === "WAITING")) return true;
  // 秘密値の登録・連絡の結果も、押した人が画面で待っている（#6452）
  if (state.secretInputs?.some((r) => r.status === "submitted" || r.notify === "sending")) return true;
  return state.jobs.some((job) => isActiveDispatchJobStatus(job.status));
}

/**
 * どれかのインスタンスが最後に取得できた状態（#6669）。
 *
 * 後から現れるコンポーネント（Issue詳細など）は、空の状態から`/api/dispatch`の応答を待つと
 * 承認欄・質問欄が遅れて出る。一覧側が同じ内容を取り続けているので、それを先に出して
 * 裏で取り直す。**押した操作が受け付けられるかの正はサーバー側**なので、少し古くても
 * 受け口で弾かれる。
 */
let lastFetched: { state: DispatchState; fetchedAt: number; startedAt: number } | null = null;

/** これより古い写しは使わない（タブを長く裏に置いた後など） */
const REUSE_MAX_AGE_MS = 60_000;

function reusableState() {
  if (!lastFetched || Date.now() - lastFetched.fetchedAt > REUSE_MAX_AGE_MS) return null;
  return lastFetched;
}

/** テスト間で写しを持ち越さないための入口 */
export function resetDispatchStateCache() {
  lastFetched = null;
}

/**
 * このフックを使っている**すべてのコンポーネント**へ「取り直せ」を配るための購読者（#1815）。
 *
 * 積んだジョブを自分の状態へ足すだけでは、**同じ画面の別のコンポーネントには届かない。**
 * Issueを作成して続けて起動した直後（`create-issue-dialog.tsx`の「作成+実装開始」）が
 * これで、ジョブを積むのは作成側のダイアログが持つ取得口、押した結果を出すのは
 * 裏で開いているIssue詳細の取得口、という別々のインスタンスになる。詳細側は次のポーリング
 * （何も動いていなければ20秒後）まで何も知らないため、その間ずっと押す前と同じ
 * 「サブPCで開始」が出たままになっていた。
 *
 * 配るのは合図だけで、状態は各インスタンスが`/api/dispatch`から取り直す（DBの読み取りのみ）。
 */
const refreshListeners = new Set<() => void>();

/** `except`（積んだ本人）以外へ配る。本人は自分で`reloadKey`を進めるため、二重に走らせない */
function notifyDispatchChanged(except: () => void) {
  for (const listener of refreshListeners) {
    if (listener !== except) listener();
  }
}

async function readErrorMessage(res: Response): Promise<string> {
  const json = (await res.json().catch(() => ({}))) as { message?: string };
  // APIは拒否理由を利用者向けの文言で返す（#1179）。そのまま出すのが最も情報量が多い
  return json.message ?? `リクエストに失敗しました (${res.status})`;
}

/**
 * `useDispatchState`の戻り値。**同じ画面で複数のコンポーネントが必要とする場合は、
 * 親で1回だけ呼んでこの型で配る**（#1262）。取得口を増やすと同じ画面のためにポーリングが
 * 何本も走る。
 */
export type DispatchStateHandle = ReturnType<typeof useDispatchState>;

export function useDispatchState(enabled: boolean) {
  // 取得済みの状態があれば、それを初期値にする（#6669）
  const [initial] = useState(() => (enabled ? reusableState() : null));
  const [state, setState] = useState<DispatchState | null>(initial?.state ?? null);
  /**
   * 最初の取得が終わったか（#1666）。**「取得中」ではなく「一度でも確定したか」。**
   *
   * `hosts`は取得前も`[]`を返すため、受け取る側からは「申告しているサブPCが1台も無い」と
   * 区別が付かない。実装開始のダイアログが選択肢を組み立てるのに使っているので、区別が付かないと
   * サブPC抜きの選択肢を先に出してから差し替えることになる。
   *
   * **失敗しても`true`にする。** 取得は20秒間隔で繰り返されるが、届かない間ずっと待たせるより、
   * 従来どおり（サブPCの選択肢が出ないだけ）で操作できる方が害が小さい。
   * ポーリングの2回目以降は`false`へ戻さない（戻すと20秒ごとに選択肢が消える）。
   */
  const [isLoaded, setIsLoaded] = useState(initial !== null);
  /**
   * 最後に**取得できた**時刻（epoch ms・#1773）。実行キューの「◯秒前に更新」に出す。
   *
   * **失敗したときは更新しない。** 取得の失敗は表面化しない作りなので（下の`load`）、
   * 失敗しても時刻を進めると「更新できていない」と「更新した結果が同じ」の区別が付かなくなる。
   * 進めずにおけば、経過だけが伸びて古いことが表示に出る。
   */
  const [fetchedAt, setFetchedAt] = useState<number | null>(initial?.fetchedAt ?? null);
  /** 取得中（#1773）。**操作の送信中（`isSubmitting`）とは別物**なので混ぜない */
  const [isFetching, setIsFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // enqueue・cancelの直後に取り直すためのキー。増やすと下のeffectが再実行される
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let fetchingTimerId: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let latest: DispatchState | null = null;

    async function load() {
      inFlight = true;
      const startedAt = Date.now();
      clearTimeout(fetchingTimerId);
      setIsFetching(true);
      try {
        const res = await fetchWithTimeout("/api/dispatch");
        if (!res.ok) return;
        const json = (await res.json()) as DispatchState;
        if (cancelled) return;
        latest = json;
        setState(json);
        const now = Date.now();
        setFetchedAt(now);
        // 後に始めた取得の結果を、先に始めた遅い応答で巻き戻さない
        if (!lastFetched || startedAt >= lastFetched.startedAt) {
          lastFetched = { state: json, fetchedAt: now, startedAt };
        }
      } catch {
        // 取得の失敗は表面化しない。ここが落ちても「このPC」での起動は使えるため、
        // エラー表示で導線を覆うより、サブPCの選択肢が出ないだけの方が害が小さい
      } finally {
        inFlight = false;
        if (!cancelled) {
          setIsLoaded(true);
          timerId = setTimeout(
            poll,
            hasActiveJob(latest) ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS,
          );
          // 速すぎて見えない回転にしないための下限（#1773）
          const remaining = MIN_FETCHING_MS - (Date.now() - startedAt);
          if (remaining > 0) {
            fetchingTimerId = setTimeout(() => setIsFetching(false), remaining);
          } else {
            setIsFetching(false);
          }
        }
      }
    }

    function poll() {
      // バックグラウンドタブでは取得せず周期だけ進める（復帰時に即時取得する）
      if (document.hidden) {
        timerId = setTimeout(poll, IDLE_POLL_INTERVAL_MS);
        return;
      }
      void load();
    }

    function handleVisibilityChange() {
      if (document.hidden || inFlight) return;
      clearTimeout(timerId);
      poll();
    }

    // 閉じていたダイアログを開いた場合など、初期値に間に合わなかった写しをここで拾う
    const cached = reusableState();
    if (cached) {
      latest = cached.state;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState((prev) => prev ?? cached.state);
      setIsLoaded(true);
    }

    void load();
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      clearTimeout(timerId);
      clearTimeout(fetchingTimerId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled, reloadKey]);

  /**
   * 次の自動更新を待たずに取り直す（#1773）。
   *
   * **積んだ直後の取り直し（`enqueue`・`cancel`ほか）と同じ経路**（`reloadKey`）を使う。
   * 押した瞬間にeffectが再実行されて`load()`が走るため、待ち時間は最大20秒から0になる。
   */
  const refresh = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);

  // 他のインスタンスが積んだ・取り消した合図を受けて取り直す（#1815）。**取得しない設定
  // （`enabled`がfalse）のときは購読しない**——閉じているダイアログのために取得を増やさない
  useEffect(() => {
    if (!enabled) return;
    refreshListeners.add(refresh);
    return () => {
      refreshListeners.delete(refresh);
    };
  }, [enabled, refresh]);

  /**
   * 自分の状態を取り直しつつ、**同じ画面の他のインスタンスにも取り直させる**（#1815）。
   * 積む・取り消す・送るのすべてで通す。
   */
  const markChanged = useCallback(() => {
    setReloadKey((key) => key + 1);
    notifyDispatchChanged(refresh);
  }, [refresh]);

  /** ジョブを積む。拒否された場合はAPIが返した理由をそのままerrorへ入れる */
  const enqueue = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      /**
       * 起動の種別。省略時は実装セッション（`LAUNCH`）。計画レビュー（#1855）は
       * `plan_review`、コードレビュー（#698）は`code_review`を渡す。
       * **セッションを立てる種別に限る**（停止・終了・追加指示は`sendSessionControl`が扱う）
       */
      kind?: "plan_review" | "code_review";
      /**
       * 起こすエージェントCLI（#2505）。省略すると既定（`claude`）で、従来どおりの挙動。
       * **実装セッション（`LAUNCH`）でだけ意味がある。**
       */
      agent?: DispatchAgent;
      /**
       * このIssueだけに使うモデル（#2717・#3192）。省略・`null`は「設定の既定に従う」。
       * **実装セッション（`LAUNCH`）でだけ意味があり、`agent`に合う語（Claudeなら
       * `fable`・`opus`・`sonnet`、Codexなら`CODEX_LOCAL_MODEL_VALUES`）でなければAPIが400で断る。**
       */
      model?: JobClaudeModel | CodexLocalModel | GeminiModel | null;
      /**
       * 「おまかせ」の判定の記録（#4853）。「実装を開始」ダイアログだけが渡す。
       * 省略・`null`は送らない（記録しない）。`model`を送らない起動ではAPIが読まない。
       */
      modelPick?: ModelPickRecord | null;
      /** 推論の強さ（#6863）。省略はCLIの既定 */
      effort?: LaunchEffort | null;
      /**
       * 別のAIへ引き継いで起動するときの、引き継ぎ元のエージェント（#3496）。
       * **実装セッション（`LAUNCH`）でだけ意味がある。** 指定すると、サブPCのpollerが元セッションの
       * やり取りとブランチの状態を要約し、元セッションを止めてから新しいセッションを起こす。
       */
      handoffFrom?: DispatchAgent;
      /** 引き継ぎ要約に元セッションの生の転記も添えるか（#3496。`handoffFrom`があるときだけ） */
      handoffTranscript?: boolean;
    }): Promise<boolean> => {
      setIsSubmitting(true);
      setError(null);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            kind: params.kind,
            agent: params.agent,
            // 「設定に従う」（null）はキーごと送らない。APIは`model`の有無で
            // 「指定なし」と「未知の値」を区別する（未知は400）
            ...(params.model ? { model: params.model } : {}),
            ...(params.model && params.modelPick ? { modelPick: params.modelPick } : {}),
            ...(params.effort ? { effort: params.effort } : {}),
            ...(params.handoffFrom
              ? {
                  handoffFrom: params.handoffFrom,
                  handoffTranscript: params.handoffTranscript === true,
                }
              : {}),
          }),
        });
        if (!res.ok) throw new Error(await readErrorMessage(res));
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに「順番待ち」を出す。押した直後こそ反応が要る
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return true;
      } catch (err) {
        setError(clientErrorMessage(err));
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 走っているセッションへの操作（停止・終了・追加指示）を積む（#1332・#1012）。
   *
   * **失敗の理由を`error`（共有）へ入れず、戻り値で返す。** `error`は起動ボタンの下に
   * 出ているため、停止に失敗した理由がそちらへ出ると、押した場所と表示が離れて話が通じない。
   *
   * 送信の直後に画面を変えないのは、積んだジョブが次の取得で`jobs`へ現れ、
   * そちらが「送信しました」を出すため（起動と同じ扱い）。
   */
  const sendSessionControl = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      kind: "interrupt" | "kill" | "instruction";
      /** `kind`が`instruction`のときの本文（#1012）。1行・500文字まで */
      instruction?: string;
      /** 未送信入力を退避してから送る（#4383）。確認ダイアログを通した操作だけが立てる */
      stashInput?: boolean;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            kind: params.kind,
            instruction: params.instruction,
            ...(params.stashInput ? { stashInput: true } : {}),
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 停滞したセッションへ、原因ごとの固定文面を送る（#2886）。
   *
   * **`sendSessionControl`の`instruction`と経路を分けているのは、こちらだけが確認待ちを
   * 外すから。** 受け口は本文が固定文面のどれかであることと、セッションが今も停滞して
   * いることを確かめてから積む（`session-stall.ts`）。任意の本文は従来どおり
   * 「追加指示」で送る。
   *
   * **失敗の理由は戻り値で返す**（`sendSessionControl`と同じ。押した場所の下に出す）。
   * 積んだジョブは次の取得で`jobs`へ現れ、そちらが「送信しました」を出す。
   */
  const sendSessionRecovery = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      /** 送る固定文面。`session-stall.ts`が持つプリセットの`body`そのまま */
      body: string;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/session-recovery", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            hostName: params.hostName,
            body: params.body,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 質問・計画の返事をClaude Codeアプリ（端末）側で受け取るかを切り替える（#2822）。
   *
   * **失敗の理由は戻り値で返す**（`sendSessionControl`と同じ。押した場所の下に出す）。
   * 送信の直後に画面を書き換えず、次の取得で`sessions`の値が変わるのを待つ——切り替えが
   * 効いたかどうかの正はサーバー側で、押した見た目だけ先に変えると効かなかったときに嘘になる。
   */
  const setSessionAnswerMode = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      tmuxSessionName: string;
      answerInApp: boolean;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/sessions/answer-mode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            tmuxSessionName: params.tmuxSessionName,
            answerInApp: params.answerInApp,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        refresh();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged, refresh],
  );

  /**
   * 手作業アシスタントの手順をサブPCで代行実行する（#1828）。
   *
   * **送るのは「どの手順か」と「画面に出ていて人が承認したコマンド」だけ。** 実行するのは
   * サーバーが手作業Issueの本文から抽出し直したもので、ここで送る文字列は照合にしか使われない
   * （本文が変わっていれば`body_changed`で拒否され、何も実行されない）。
   *
   * 失敗の理由は`error`（共有）へ入れず戻り値で返す（`sendSessionControl`と同じ理由。
   * 押した場所と表示が離れると話が通じない）。
   */
  /**
   * 手作業Issueを実施するエージェントセッション（#2771）を積む。**失敗の理由は戻り値で返す**
   * （`sendSessionControl`と同じ。押した場所の下に出す）。
   */
  const startManualStepSession = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      agent: DispatchAgent;
      /** 省略時は設定の既定に従う（セッションの復旧で前回と同じ設定のまま起こすとき） */
      model?: ClaudeLocalModel | CodexLocalModel;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            kind: "manual_step_session",
            agent: params.agent,
            model: params.model,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに「順番待ち」を出す（起動ジョブと同じ）
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  const runManualStep = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      /** 実行する手順の`- [ ]`の行番号 */
      stepLine: number;
      /** 画面に出ていて、人が承認したコマンド（`<…>`が入ったままのテンプレート） */
      command: string;
      /**
       * 人が埋めたプレースホルダの値（#2403。`<控えたkey>` → 値）。
       *
       * **送るのは値だけ**で、差し込んだコマンドは送らない。差し込みはサーバーとpollerが
       * 本文と照合したあとに行うので、この値はコマンドの構造を変えられない。
       */
      placeholderValues?: Record<string, string> | null;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            kind: "manual_step",
            stepLine: params.stepLine,
            command: params.command,
            placeholderValues: params.placeholderValues ?? undefined,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリング（最短5秒）を待たずに「送信しました」を出す。押した直後こそ反応が要る
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 走っている代行実行を1件だけ止める（#1882）。
   *
   * **自動実行の中断（`controlManualStepRun`の`stop`）とは別物。** あちらは実行そのものを
   * 終わらせるが、こちらは手順ごとに「承認して実行」を押した1件を止めるための口。
   */
  const abortManualStep = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      hostName: string;
      targetJobId: string;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            host: params.hostName,
            kind: "manual_step_abort",
            targetJobId: params.targetJobId,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * サブPCのチェックアウトを更新してpollerを畳む（#1875）。
   *
   * **送るのはホスト名だけ。** Issueに紐づく操作ではないため、リポジトリも番号も渡さない
   * （サーバー側が埋め草を入れる）。
   *
   * 失敗の理由は`error`（共有）へ入れず戻り値で返す（`runManualStep`と同じ理由。押した場所と
   * 表示が離れると話が通じない）。
   */
  const requestSelfUpdate = useCallback(
    async (hostName: string): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host: hostName, kind: "self_update" }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに状態を出す。**pull型で最大30秒何も起きない**ため
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * サブPCをホストごと再起動する（#2496）。
   *
   * **`requestSelfUpdate`とは別の操作。** あちらが畳むのはpollerのプロセスだけで、走っている
   * 実装セッションは残る。こちらはOSごと落ちるため、セッションは全部消えて会話も戻らない。
   *
   * 送るのはホスト名だけで、失敗の理由は戻り値で返す（`requestSelfUpdate`と同じ形）。
   */
  const requestReboot = useCallback(
    async (hostName: string): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host: hostName, kind: "reboot" }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに状態を出す。**pull型で届くまで数秒〜30秒何も起きない**ため
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * リモートセッションを終了する（#4845）。リモートセッション画面と同じ
   * `DELETE /api/remote-sessions?id=`を呼ぶ（`REMOTE_SESSION_KILL`を積むだけで、tmuxを畳むのは
   * poller）。失敗の理由は戻り値で返す（`requestReboot`と同じ形）。
   */
  const stopRemoteSession = useCallback(
    async (id: string): Promise<{ ok: true } | { ok: false; message: string }> => {
      try {
        const res = await fetch(`/api/remote-sessions?id=${encodeURIComponent(id)}`, { method: "DELETE" });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        // 次のポーリングを待たずに「終了中」にする。**pull型で届くまで数秒〜30秒何も起きない**ため
        setState((prev) =>
          prev
            ? {
                ...prev,
                remoteSessions: prev.remoteSessions?.map((session) =>
                  session.id === id ? { ...session, stopping: true } : session,
                ),
              }
            : prev,
        );
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      }
    },
    [markChanged],
  );

  /**
   * CodexのRemote Control相当（#2524）。ペアリングコードを1枚発行させる。
   *
   * **`requestReboot`と同じくホスト名だけを送る。** 繋がる先はホストごとで、Issueには
   * 紐づかない（`serverName`はホスト名で、そこに載るのはそのホストのCodexセッション全部）。
   *
   * 発行されたコードは次のポーリングでジョブの行に載って戻ってくる（**押した本人のブラウザに
   * だけ出る資格情報**なので、ここでも共有の`error`へは入れず戻り値で返す）。
   */
  const requestCodexPairing = useCallback(
    async (hostName: string): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ host: hostName, kind: "codex_pairing" }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに状態を出す。**pull型で届くまで数秒〜30秒何も起きない**ため
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 確認環境（#2444）を起こす・最新へ入れ替える・止める。
   *
   * **送るのはホスト名・リポジトリ・操作の3つだけ。** Issueに紐づく操作ではないので番号は
   * 渡さない（サーバー側が埋め草を入れる）。ポートも起動コマンドもサブPC側が決める。
   *
   * 失敗の理由は`error`（共有）へ入れず戻り値で返す（`requestSelfUpdate`と同じ理由。押した
   * 場所と表示が離れると話が通じない）。
   */
  const requestPreview = useCallback(
    async (params: {
      hostName: string;
      repositoryFullName: string;
      action: "start" | "refresh" | "stop";
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            host: params.hostName,
            kind: "preview",
            repository: params.repositoryFullName,
            action: params.action,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { job: DispatchJobView };
        // 次のポーリングを待たずに状態を出す。**pull型で最大30秒何も起きない**ため
        setState((prev) => (prev ? { ...prev, jobs: [json.job, ...prev.jobs] } : prev));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 手作業アシスタントの自動実行（#1882）を開始・中断・再開する。
   *
   * **失敗の理由は戻り値で返す**（`sendSessionControl`と同じ）。`error`は起動ボタンの下に
   * 出るため、アシスタントの中で押した結果がそちらへ出ると押した場所と表示が離れる。
   *
   * 返ってきた状態はポーリングを待たずに手元へ反映する。**押した直後こそ反応が要る**
   * （中断は特に、押しても止まった様子が出ないと何度も押される）。
   */
  const controlManualStepRun = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      action: "start" | "stop" | "resume";
      /** `start`のときの積み先。中断・再開では開始時のホストをサーバーが覚えている */
      hostName?: string;
      /** `start`のときの同意（失敗したときに出力をClaudeへ送ってよいか。#1869） */
      diagnoseConsent?: boolean;
    }): Promise<{ ok: true; run: ManualStepRunView } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/manual-steps/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            action: params.action,
            host: params.hostName,
            diagnoseConsent: params.diagnoseConsent,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { run: ManualStepRunView };
        setState((prev) =>
          prev
            ? {
                ...prev,
                manualStepRuns: [
                  json.run,
                  ...prev.manualStepRuns.filter(
                    (run) =>
                      run.repositoryFullName !== json.run.repositoryFullName ||
                      run.issueNumber !== json.run.issueNumber,
                  ),
                ],
              }
            : prev,
        );
        markChanged();
        return { ok: true, run: json.run };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  const cancel = useCallback(async (jobId: string): Promise<boolean> => {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      markChanged();
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }, [markChanged]);

  /**
   * 終了したジョブの表示を消す（#1479）。取り消し（`cancel`）とは別で、既に終わったものだけが対象。
   *
   * **成功したらポーリングを待たずに手元から落とす。** 次の取得まで最大20秒あり、その間
   * 消えないと押せていないように見える（サーバー側は`dismissedAt`が入っており、取り直しても戻らない）。
   */
  const dismiss = useCallback(async (jobId: string): Promise<boolean> => {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}/dismiss`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      setState((prev) =>
        prev ? { ...prev, jobs: prev.jobs.filter((job) => job.id !== jobId) } : prev,
      );
      markChanged();
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }, [markChanged]);

  /**
   * 順番待ちのジョブを先頭へ上げる（#1541）。
   *
   * **成功したらポーリングを待たずに手元の並びも直す。** 次の取得まで最大20秒あり、
   * その間に並びが変わらないと押せていないように見える。サーバー側の値と同じ規則
   * （同じホストの順番待ちの最大値+1）で置き換えるので、取り直しても並びは変わらない。
   */
  const prioritize = useCallback(async (jobId: string): Promise<boolean> => {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}/prioritize`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      setState((prev) => {
        if (!prev) return prev;
        const target = prev.jobs.find((job) => job.id === jobId);
        if (!target) return prev;
        const top = prev.jobs.reduce(
          (max, job) =>
            job.targetHost === target.targetHost && job.status === "QUEUED"
              ? Math.max(max, job.queuePriority)
              : max,
          0,
        );
        return {
          ...prev,
          jobs: prev.jobs.map((job) =>
            job.id === jobId ? { ...job, queuePriority: top + 1 } : job,
          ),
        };
      });
      markChanged();
      return true;
    } catch (err) {
      setError(clientErrorMessage(err));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }, [markChanged]);

  /**
   * 順番待ちの起動ジョブを別のホストへ移す（#5589）。**押すのは人**で、自動では呼ばない。
   *
   * 失敗の理由は共有の`error`へ入れず戻り値で返す（押した行のそばへ出すため。
   * `sendSessionControl`と同じ形）。成功したら取り直して、移った先の並びに反映する。
   */
  const reassign = useCallback(
    async (
      jobId: string,
      toHostName: string,
    ): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}/reassign`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toHostName }),
        });
        if (!res.ok) throw new Error(await readErrorMessage(res));
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 計画への返事を送る（#2061）。**押すのは人**で、ここは押された内容をサーバーへ渡すだけ。
   * 端末へキーを送る経路は持たない（受け取るのは計画を出したフック）。
   *
   * 失敗の理由は`error`（共有）へ入れず戻り値で返す（`sendSessionControl`と同じ理由。
   * 押した場所と表示が離れると話が通じない）。
   */
  const decidePlan = useCallback(
    async (params: {
      id: string;
      decision: "approve" | "revise" | "defer";
      /** `decision`が`revise`のときの本文。そのままClaudeへ渡る */
      text?: string;
      /** 指定時は、承認後に同じCLIの新規セッションへ引き継ぐ */
      handoffModel?: string;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/plan-decision", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * Claude Codeからの質問に、画面から答える（#2189）。
   *
   * 端末へキーを送る経路は持たない（受け取るのは質問を送ったフック）。失敗の理由は
   * `error`（共有）へ入れず戻り値で返す（`decidePlan`と同じ理由）。
   */
  const answerQuestion = useCallback(
    async (params: {
      id: string;
      decision: "answer" | "defer";
      /** `decision`が`answer`のときの回答。選んだラベルと「その他」の自由記述 */
      answers?: SessionQuestionAnswerInput[];
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/question-answer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 手作業セッションが実行しようとしているコマンドを、許可・却下する（#6678）。一覧（#6760）は
   * `itemIds`で選んだ操作だけを承認し、`revoke`で承認済みの残りを取り消す
   */
  const decideCommandApproval = useCallback(
    async (params: {
      id: string;
      decision: CommandApprovalDecision | "revoke";
      itemIds?: string[];
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/command-approval", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * エージェント別の新規実行の一時停止を、人が手動で切り替える（#2994）。
   *
   * **失敗の理由は戻り値で返す**（`setSessionAnswerMode`と同じ。押した場所の下に出す）。
   * 送信の直後に画面を書き換えず、次の取得で`agentPause`の値が変わるのを待つ
   * （切り替えが効いたかどうかの正はサーバー側）。
   */
  const setAgentDispatchPaused = useCallback(
    async (params: {
      agent: DispatchAgent;
      paused: boolean;
    }): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/agent-pause", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent: params.agent, paused: params.paused }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        markChanged();
        refresh();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged, refresh],
  );

  /**
   * エージェントの「再開」を1回で行う（#3045）。新規実行のブロックを解除し、一括停止で止まって
   * いるセッションへ固定の1行を積む（対象の選び直しと送る本文はサーバーが決める）。
   *
   * **失敗の理由は戻り値で返す**（`setAgentDispatchPaused`と同じ。押した場所の下に出す）。
   * 一部のセッションへ積めなかったときも`ok: true`で、`failed`に理由を入れて返す
   * （ブロックの解除は成立しているため）。
   */
  const resumeAgentSessions = useCallback(
    async (params: {
      agent: DispatchAgent;
    }): Promise<
      | { ok: true; resumed: number; failed: { repositoryFullName: string; issueNumber: number; message: string }[] }
      | { ok: false; message: string }
    > => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/agent-resume", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent: params.agent }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as {
          resumed: number;
          failed: { repositoryFullName: string; issueNumber: number; message: string }[];
        };
        markChanged();
        refresh();
        return { ok: true, resumed: json.resumed, failed: json.failed };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged, refresh],
  );

  /**
   * 依存待ちの再確認・再開・解除（#4321）。結果はその場で`dependencyWaits`へ反映し、
   * 次の取得を待たない（スマホから押した結果がすぐ見える）。
   */
  const controlDependencyWait = useCallback(
    async (params: {
      id: string;
      action: "recheck" | "resume" | "cancel" | "revise" | "schedule" | "resolve-date";
      /** `schedule`の日時（ISO 8601）と、その日時の扱い（#6730） */
      until?: string;
      then?: "resume" | "confirm" | "ready";
      /** 未送信入力を退避してから再開指示を送る（#4383）。確認ダイアログを通した再開だけが立てる */
      stashInput?: boolean;
    }): Promise<{ ok: true; wait: DependencyWaitView } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/dependency-wait", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { wait: DependencyWaitView };
        setState((prev) =>
          prev
            ? {
                ...prev,
                dependencyWaits: [
                  json.wait,
                  ...(prev.dependencyWaits ?? []).filter((w) => w.id !== json.wait.id),
                ],
              }
            : prev,
        );
        markChanged();
        return { ok: true, wait: json.wait };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 依存先を持たない日付待ち（#6742）の登録。確認待ちのIssueに日時を決めて待たせ、その場で
   * `dependencyWaits`へ反映する（`controlDependencyWait`と同じく、次の取得を待たない）。
   */
  const registerDateWait = useCallback(
    async (params: {
      repositoryFullName: string;
      issueNumber: number;
      /** `YYYY-MM-DD` または `YYYY-MM-DD HH:MM`（日本時間） */
      until: string;
      then: "confirm" | "ready";
    }): Promise<{ ok: true; wait: DependencyWaitView } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/dependency-wait", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "register-date",
            repository: params.repositoryFullName,
            issue: params.issueNumber,
            until: params.until,
            then: params.then,
          }),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        const json = (await res.json()) as { wait: DependencyWaitView };
        setState((prev) =>
          prev
            ? {
                ...prev,
                dependencyWaits: [
                  json.wait,
                  ...(prev.dependencyWaits ?? []).filter((w) => w.id !== json.wait.id),
                ],
              }
            : prev,
        );
        markChanged();
        return { ok: true, wait: json.wait };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged],
  );

  /**
   * 秘密値の入力（#6452）の送信・取り消し・送り直し。**値は引数で受けて送るだけで、状態には持たない。**
   */
  const controlSecretInput = useCallback(
    async (
      params:
        | { id: string; action: "submit"; value: string; replace: boolean }
        | { id: string; action: "cancel" | "notify" },
    ): Promise<{ ok: true } | { ok: false; message: string }> => {
      setIsSubmitting(true);
      try {
        const res = await fetch("/api/dispatch/secret-input", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return { ok: false, message: await readErrorMessage(res) };
        refresh();
        markChanged();
        return { ok: true };
      } catch (err) {
        return { ok: false, message: clientErrorMessage(err) };
      } finally {
        setIsSubmitting(false);
      }
    },
    [markChanged, refresh],
  );

  return {
    hosts: state?.hosts ?? [],
    jobs: state?.jobs ?? [],
    sessions: state?.sessions ?? [],
    manualStepRuns: state?.manualStepRuns ?? [],
    planRequests: state?.planRequests ?? [],
    questionRequests: state?.questionRequests ?? [],
    dependencyWaits: state?.dependencyWaits ?? [],
    commandApprovals: state?.commandApprovals ?? [],
    commandPlans: state?.commandPlans ?? [],
    decideCommandApproval,
    secretInputs: state?.secretInputs ?? [],
    controlSecretInput,
    parentRuns: state?.parentRuns ?? [],
    remoteSessions: state?.remoteSessions ?? [],
    releases: state?.releases ?? EMPTY_DISPATCH_RELEASE_STATE,
    controlDependencyWait,
    registerDateWait,
    concurrency: state?.concurrency ?? null,
    agentPause: state?.agentPause ?? { claude: null, codex: null, gemini: null },
    isLoaded,
    fetchedAt,
    isFetching,
    /**
     * いま使っている取得間隔（#1773）。**上のeffectと同じ判定を使う**ので、画面に出す
     * 「20秒ごと」と実際の周期がずれない。
     */
    pollIntervalMs: hasActiveJob(state) ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS,
    refresh,
    error,
    setError,
    isSubmitting,
    enqueue,
    sendSessionControl,
    sendSessionRecovery,
    setSessionAnswerMode,
    setAgentDispatchPaused,
    resumeAgentSessions,
    startManualStepSession,
    runManualStep,
    abortManualStep,
    controlManualStepRun,
    requestSelfUpdate,
    requestReboot,
    stopRemoteSession,
    requestCodexPairing,
    requestPreview,
    cancel,
    dismiss,
    prioritize,
    reassign,
    decidePlan,
    answerQuestion,
  };
}

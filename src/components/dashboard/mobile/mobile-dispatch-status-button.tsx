"use client";

import { ListOrdered } from "lucide-react";
import { useState } from "react";

import {
  DispatchQueueBadge,
  DispatchQueueContent,
  describeDispatchQueueTitle,
} from "@/components/dashboard/dispatch-queue-content";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useDispatchState, type DispatchStateHandle } from "@/hooks/use-dispatch-state";
import { useReferenceNavigation } from "@/hooks/use-reference-navigation";
import { summarizeDispatchQueue } from "@/lib/dispatch/queue-summary";

/**
 * スマホのヘッダー右上に常設する実行状況（#1638）。
 *
 * **従来、サブPCの様子はホーム画面でしか見られなかった。** 実行キューを開くボタンはPCの
 * トップバー（`hidden md:flex`）にしかなく、スマホ向けにはホームへ「実行中のセッション」の節を
 * 置いて代用していた（#1567）ため、Issue一覧やPR画面を見ている最中に何が走っているかを
 * 確かめられなかった。中身はPCの実行キューと同じ`DispatchQueueContent`で、**押しやすい下から
 * 出す**ぶんだけが違う。
 *
 * **既に`useDispatchState`を呼んでいる画面は、その`dispatch`を渡す。** スマホの各画面は
 * `issue-deck-shell.tsx`が条件付きで1つだけmountするので置くだけならポーリングは1本だが、
 * Issue一覧は`IssueList`が実行先の解決のために自前で取っている（#1262）。同じ画面のために
 * 取得口を増やさないという取り決めに従い、渡された場合は自分では取りに行かない
 * （`dispatch-queue-button.tsx`と同じ形）。
 *
 * **行のタイトルからIssue詳細へ飛べる**（#1625）。押したらシートを閉じてから遷移するのはPCの
 * ポップオーバーと同じ。遷移はURLを書き換えるだけの`useReferenceNavigation`で足りるため、
 * **置いた画面からpropsで配ってもらわず自分で呼ぶ**——このボタンはヘッダーを持つ画面すべてに
 * 置くので、配ると渡し忘れた画面だけ行が押せないという食い違いが生まれる
 * （`dispatch-issue-title.tsx`が避けたかった状態そのもの）。
 * ただし**呼ぶのはシートの中身（`SheetBody`）だけ**にしてある。あちらはルーターを要求する
 * （`useRouter`）ので、常に描かれる側で呼ぶと、このボタンを含む画面のテストがすべて
 * ルーターのマウントを求められる。開いていないシートの中身はRadixが描かない。
 *
 * **申告しているホストが1台も無ければ何も出さない**（PCの実行キューのボタンと同じ判定）。
 * ディスパッチを使っていない環境で、押しても空のシートしか出ないアイコンを残さない。
 *
 * **開閉は外から渡せる**（#1933）。ホームのサブPCのカードを押したときも同じシートを開くため、
 * 置いた画面が状態を持てるようにしてある。渡されなければ従来どおり自分で持つ
 * （このボタンを置いただけの画面に状態の持ち回りを強いない）。
 */
export function MobileDispatchStatusButton({
  dispatch: injected,
  open: controlledOpen,
  onOpenChange,
}: {
  dispatch?: DispatchStateHandle;
  /** 外から開閉を持つ場合（#1933）。`onOpenChange`と対で渡す */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const own = useDispatchState(injected === undefined);
  const dispatch = injected ?? own;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const summary = summarizeDispatchQueue(dispatch.jobs, dispatch.concurrency, dispatch.hosts);

  // 最初の取得が終わるまではアイコンだけ先に出し、バッジは取得後に付く（#4107）。
  // 取得後にホストが無いと分かったときだけ消す
  if (dispatch.isLoaded && dispatch.hosts.length === 0) return null;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          aria-label="実行状況"
          // 取得前は押しても中身が空なので、アイコンだけ先に出して押せないようにする（#4107）
          disabled={!dispatch.isLoaded}
          className="relative flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ListOrdered className="size-5" />
          <DispatchQueueBadge summary={summary} />
        </button>
      </SheetTrigger>
      {/*
        ホストの様子とキューを合わせると縦に伸びるため、画面の高さの85%までにして中を
        スクロールさせる。見出し・更新・一括操作は固定し、その下だけスクロールする（#3818）。`svh`なのはiOS Safariのアドレスバーぶんでシートが画面外へ
        はみ出さないようにするため
      */}
      <SheetContent side="bottom" className="max-h-[85svh] gap-2 overflow-hidden p-4 pb-8">
        <SheetHeader className="p-0">
          <SheetTitle className="text-sm">実行状況</SheetTitle>
          <SheetDescription className="text-xs">
            {describeDispatchQueueTitle(summary, dispatch.releases?.active.length ?? 0)}
          </SheetDescription>
        </SheetHeader>
        <SheetBody dispatch={dispatch} onClose={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}

/**
 * シートの中身。**開いている間しか描かれない**ので、ここでルーターを要求するフック
 * （`useReferenceNavigation`）を呼ぶ。閉じている側で呼ぶと、このボタンを置いた画面すべての
 * テストがルーターのマウントを求めることになる。
 */
function SheetBody({
  dispatch,
  onClose,
}: {
  dispatch: DispatchStateHandle;
  onClose: () => void;
}) {
  const { openIssue, openRemoteSessions } = useReferenceNavigation();

  return (
    <DispatchQueueContent
      dispatch={dispatch}
      pinTop
      // 開いたまま後ろの画面だけが変わると何が起きたのか分からないので、閉じてから遷移する
      onOpenIssue={(issueId) => {
        onClose();
        openIssue(issueId);
      }}
      onOpenRemoteSessions={() => {
        onClose();
        openRemoteSessions();
      }}
    />
  );
}

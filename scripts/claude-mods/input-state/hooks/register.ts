// 入力欄の状態を、pollerが読むファイルへ書き出す（#6846。docs/multi-agent/claude-mod-input.md）。
//
// 1行の `<連番> <書いた時刻のepochミリ秒> <busy|waiting|idle|unknown> <empty|draft>`。
// **入力欄の本文は書かない**（打ちかけの文章に秘密値が入りうる）。
// 連番はpollerが「いまも更新されている」ことを確かめるために使う。
// 書き先はランチャー（scripts/run-issue-session.sh）が環境変数で渡す。無ければ何もしない。
//
// ここでは読み取りだけを行う。送信・入力欄の書き換えはしない。
import type { Register } from 'claude-code'

const INTERVAL_MS = 500

export const register: Register = (on) => {
  let sequence = 0
  let writing = false

  on('session.start', async ($, e, next) => {
    const file = await $.env.get('ISSUE_DECK_INPUT_STATE_FILE')
    if (!file) return next(e)

    const write = async () => {
      // 前の書き込みが終わっていなければ飛ばす（古い値が後から上書きするのを防ぐ）
      if (writing) return
      writing = true
      try {
        const { state } = await $.session.info()
        const { text } = await $.prompt.read()
        const now = await $.clock.now()
        sequence += 1
        await $.fs.write(file, `${sequence} ${now} ${state?.status ?? 'unknown'} ${text === '' ? 'empty' : 'draft'}\n`)
      } finally {
        writing = false
      }
    }

    $.clock.every(INTERVAL_MS, () => {
      // 失敗しても次の周期で書き直す。書けないままならpollerは更新が止まったとみなして送らない
      void write().catch(() => {})
    })

    return next(e)
  })
}

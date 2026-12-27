# 本番（PM2）のメモリ設定

本番のissue-deckはVPS上のPM2で`next start`として常駐している（[`deploy/ecosystem.config.js`](../deploy/ecosystem.config.js)）。
このファイルの`node_args`（Nodeのヒープ上限）と`max_memory_restart`（PM2がプロセスを殺す閾値）を
触るとき、値の根拠が分からないと安全側にも危険側にも動かせないため、経緯と実測値をここに残す。

## PM2再起動検知の通知はどこから来るか

VPS側のリポジトリ（`guchi-apps/vps`）の`scripts/pm2-monitor.sh`がcronで**5分ごと**に動き、
`pm2 jlist`の`restart_time`を前回値（`/var/lib/vps-monitor/pm2-restarts`）と比較している。
増えていれば「⚠️ PM2再起動検知: issue-deck」を通知する（かつての通知先Signalyは廃止した。#5180）。つまり通知が5分おきに届く状態は、
**issue-deckのプロセスが5分に1回以上落ちて再起動している**ことを意味する。

デプロイ（`.github/workflows/deploy.yml`→VPSの`app-deploy-gate`。#4804）は`pm2 delete` → `pm2 start`で入れ替えるため
`restart_time`が0に戻る。デプロイ自体でこの通知が出ることはない。

## 経緯

| 時期 | 設定 | 何が起きたか |
| --- | --- | --- |
| #1121 以前 | ヒープ上限なし（既定 約1006MB） / `max_memory_restart: 512M` | 再起動ループなし |
| #1121（[guchi-apps/vps#62](https://github.com/guchi-apps/vps/issues/62)の一環） | `--max-old-space-size=128` / `320M` | issue-deckだけ再起動ループになり、PM2再起動検知が5分おきに届いた（#1546） |
| #1546 | `--max-old-space-size=256` / `512M` | ヒープ上限の明示（#1121の意図）は残しつつ、殺す閾値を#1121以前の値へ戻した |
| #2331（2026-08-25） | `--max-old-space-size=256` / `768M` | 512Mでも足りず7〜8分ごとの再起動になった。**リークではなく、平常時のピーク（実測506MB）が512Mに接していた**ため閾値を上げた |
| #3017（2026-09-18） | `--max-old-space-size=256 --max-semi-space-size=8` / `768M`・`next.config.mjs` | 再起動は起きていない。**使用量そのものを減らす**ために、若い世代の上限を明示し、設定ファイルをTypeScriptでなくした（下の「実測値（#3017）」） |
| #3027（2026-09-19） | 同上（据え置き） | 本番で効果を確認。RSSのピークが645〜741MB→552〜570MBに下がったため、**閾値は768Mのまま据え置いた**（下の「実測値（#3027・本番での確認）」） |

#1121は「メモリ2GBのVPSにNext.jsが10本常駐しており、既定のヒープ上限では各プロセスが使わない
メモリを抱え込む」という全アプリ共通の対応で、8アプリへ同じ`128MB / 320M`を適用したもの。

> **この「2GB」は現在の実態と合わない。** #2331時点の`free -m`はVPS全体で`total 3910MB`
> （空き`available 1362MB`・Swap使用536MB）だった。#1121が前提にした数字のままドキュメントに
> 残っていたもので、閾値を決めるときは実測（`free -m`）を見ること。
issue-deckは**実測RSSが10本中で最大（当時200MB）**のアプリで、他アプリで問題にならなかった
320Mが唯一足りなかった。#1121のissue本文自身が「128MBが狭すぎる場合は再起動ループになる」と
デプロイ後の確認事項に挙げていたケースにあたる。

## 実測値（#1546・サブPCでのローカル実測）

`pnpm build`した本番ビルドを`next start`で起動し、未ログインのトップ（ログイン画面）へ
100リクエストずつ投げてRSSを測ったもの。GitHub APIも認証済みの画面も通らない**最低限の負荷**での値。

| リクエスト数 | ヒープ上限128MB | ヒープ上限256MB |
| --- | ---: | ---: |
| 起動直後 | 152 MB | 156 MB |
| 100 | 165 MB | 166 MB |
| 300 | 181 MB | 188 MB |
| 500 | 206 MB | 203 MB |

読み取れること。

- ログイン画面を返すだけで500リクエスト後に**RSS 200MB超**まで伸び、頭打ちになっていない。
  閾値320Mに対する余裕は100MB少々しかなく、実運用（GitHubのGraphQL応答、画像アップロード
  最大10MB、ブラウザからの複数の定期ポーリング）を足せば普通に超える。
- **ヒープ上限を128MB→256MBに広げてもRSSはほぼ変わらない**（206MB→203MB）。この負荷では
  ヒープ上限がRSSの支配要因ではないため、広げること自体でVPSのメモリが増えるわけではない。
  一方で「大きなJSONの処理中に128MBのヒープを使い切って落ちる」経路は消せる。

そのため#1546では、`max_memory_restart`を#1121以前の`512M`へ戻すことを主な対処とし、
ヒープ上限も256MBへ広げた（どちらの原因でも再起動が止まるようにした）。

## 実測値（#2331・本番VPSでの実測）

#1546の実測はサブPCでの最低限の負荷だったため、実運用のRSSがどこで頭打ちになるのかは
分かっていなかった。#2331では**本番のプロセスそのもの**を30秒ごとに10分ぶん測った。

```
21:51:07 pid=544696 rss=284MB     ← 起動直後
21:51:38 pid=544696 rss=472MB
21:52:08 pid=544696 rss=448MB
21:53:39 pid=544696 rss=491MB
21:54:09 pid=544696 rss=506MB     ← ここでPM2が殺した
21:55:09 pid=545388 rss=376MB     ← pidが変わる＝再起動
21:56:10 pid=545388 rss=477MB
21:57:10 pid=545388 rss=384MB
22:00:12 pid=545388 rss=379MB
22:01:13 pid=545388 rss=401MB
```

読み取れること。

- **RSSは376〜506MBを上下しており、増え続けてはいない**。GCのたびに380MB台へ戻る。
  リークなら閾値を上げても周期が伸びるだけだが、そうではなかった
- 殺されたのは506MBに達した直後で、**512Mが平常時のピークに接していた**だけ
- したがって**閾値を上げても実使用量は増えない**。すでにその量を使っており、殺されるのを止める
  だけになる。VPSの空きは同時点で1.3GBあり、観測ピーク506MBに対して768Mなら260MBの余裕が残る

同時点の`pm2 describe issue-deck`は`Used Heap 127.76MiB` / `Heap Size 217.15MiB`で、
RSS 481MBとの差**約264MBはヒープ外**（Prismaのクエリエンジン・undiciのバッファ・コード領域）。
`--max-old-space-size`を触ってもこの264MBは減らないので、ヒープ上限は256MBのまま据え置いた。

## 実測値（#3017・使用量を減らす設定の比較）

#2331までは「殺されないようにする」対応で、使用量そのものは減らしていなかった。#3017では
本番と同じNode 24・同じ`node_args`の本番ビルドをサブPCで起動し、**設定を1つずつ変えて**比べた。
負荷はログイン画面へ900リクエスト（300件ごとに計測し、最後に5秒置く）。値は静置後のRSSで、
複数回測ったものは平均。

| 設定 | RSS | 備考 |
| --- | ---: | --- |
| 変更前（`next.config.ts`・若い世代は既定） | 353 MB | スレッド36本。`next-swc`のネイティブバイナリが28MB常駐 |
| ＋`MALLOC_ARENA_MAX=2` | 340 MB | 測定のぶれと区別できない。**見送り** |
| `next.config.mjs` | 311 MB | スレッド24本。SWCが読み込まれなくなる |
| `.mjs`＋`preloadEntriesOnStart: false`＋`cacheMaxMemorySize: 0` | 292 MB | 起動直後は−22MBだが定常では−10〜18MB。初回表示が遅くなるため**見送り** |
| `.mjs`＋`--max-semi-space-size=16` | 249 MB | heapTotal 100MB |
| **`.mjs`＋`--max-semi-space-size=8`（採用）** | **224 MB** | heapTotal 85MB。処理時間は既定と同じ（900リクエストで17〜20秒） |
| `.mjs`＋`--max-semi-space-size=4` | 219 MB | 8MBとの差は測定のぶれの範囲 |
| `.mjs`＋`--max-old-space-size=192` | 319 MB | 効果なし |
| `.mjs`＋`--max-old-space-size=128` | 228 MB | #1546でヒープ不足が疑われた値。同じ効果がsemi-spaceで取れるので**触らない** |
| `next.config.ts`＋`next start --experimental-next-config-strip-types`＋semi 8 | 222〜241 MB | `.mjs`と同等。下記の理由で**見送り** |

読み取れること。

- **常駐の大半はコードではなく既定値だった。** Node 24は若い世代（new space）を大きく取り、
  不要になったオブジェクトを抱えたままヒープが195MBまで膨らむ。上限を8MBにするとheapTotalは
  85MBで落ち着く。`--max-old-space-size`は古い世代の上限なので、ここには効かない（192MBで変化なし）
- **`next.config.ts`は本番でもコストがある。** `next start`は設定ファイルをトランスパイルする
  ためだけにSWCを読み込み（`next/dist/build/next-config-ts/transpile-config.js`）、そのまま常駐する。
  `.mjs`にすれば読み込まれない。型は`// @ts-check`＋JSDocと`tsconfig.json`の`include`で残している
- **型除去フラグ（`--experimental-next-config-strip-types`）を採らなかった理由。** 減り方は`.mjs`と
  同じだが、(1) experimentalで、(2) **失敗すると警告1行だけでSWCへ戻る**ためメモリの後退に
  気付けず、(3) 起動のたびに`MODULE_TYPELESS_PACKAGE_JSON`の警告が本番ログへ出る。
  拡張子を変えるほうは一度直せば戻らない
- プロセス内キャッシュ（`issue-run-cache.ts`・`conditional-request.ts`など）はすべて件数上限と
  TTLを持っており、増え続けるものは無かった。`next/image`・`sharp`は使っていない。
  Prismaのクエリエンジン本体の常駐は9MB

**この表はログイン画面だけの負荷で、本番の絶対値とは一致しない**（本番は認証後の画面と
GitHubの応答を扱い、#2331の実測でheapUsedが128MBある）。減る向きは同じと見込むが、
効果は本番で確かめる。

### 反映の前後を本番で比べる

`[memory]`行は起動ごとに最大値の更新を出すので、デプロイの前後でそれぞれの最大値を比べる。

```bash
sudo su github-user -s /bin/bash -c 'pm2 logs issue-deck --lines 2000 --nostream' | grep '\[memory\]' | tail -40
```

- `heapTotal`が200MB前後から100MB前後へ下がっていれば、semi-spaceが効いている
- スレッド数が減っていれば、SWCが読み込まれていない（`ls /proc/$(pm2 pid issue-deck)/task | wc -l`）
- **Nodeのメジャーを上げたら測り直す。** 若い世代の既定値はV8の版で変わる
- 新しいピークが安定して低いと分かったら、`max_memory_restart`（768M）を「ピーク＋余裕」で
  下げ直してよい。**先に下げない**（#1546・#2331の再起動ループと同じことになる）。
  **#3027で確認した結果、下げなかった**（理由は次の節）

同じVPSの他のNext.jsアプリも同じ構成なら同じ原因を抱えている。横展開は本番で効果を確かめてから、
リポジトリごとのIssueで行う（[multi-repo-changes.md](multi-repo-changes.md)）。
**上の`pm2 logs ... | grep '[memory]'`は、いま動いているプロセスのログしか読めない。**
反映前後を比べるには、次の節のとおり過去のプロセスのログファイルを直接読む。

## 実測値（#3027・本番での確認）

#3017の効果を本番の`[memory]`ログで、反映前後の**約4時間生きたプロセスどうし**で比べた。

| 区間 | 反映 | RSSのピーク | heapTotal |
| --- | --- | ---: | ---: |
| v6.1.1〜v6.3.0の各プロセス | 前 | **645〜741MB** | 226〜276MB |
| v7.2.0（約4時間） | 後 | 552MB | 158MB |
| v7.3.0（約4時間） | 後 | 553MB | 164MB |
| v7.4.0（約1.8時間） | 後 | 570MB | 158MB |
| v7.5.0（起動後2時間の時点） | 後 | 565MB | 154MB |

読み取れること。

- **RSSのピークは約130〜170MB、heapTotalは約35%下がった**。反映後の4プロセスは552〜570MBに収まる。
  サブPCの実測（353→210MB、約40%減）より小さいのは、本番が認証後の画面とGitHubの応答を扱うため。
  稼働中の`pm2 describe`は`Heap Size 98〜108MB`・`restarts 0`で、semi-spaceが効いた形になっている
- **反映前のピークは「#2331の506MB」より高い645〜741MBだった。** 741MBは768Mの27MB手前で、
  殺される寸前だった。#2331の506MBは、当時の512Mの閾値に頭を切られた値
- **`max_memory_restart`は768Mのまま据え置いた。** 閾値は保険で、下げても使用量は減らない
  （得られるのは「リークしたときに早く殺せる」だけ）。反映後のピーク約580MBに対して約190MBの
  余裕があり、観測は約4時間のプロセスまでで、半日以上生きたプロセスのピークは見ていない。
  詰めて再起動ループ（#1546・#2331）になる危険のほうが大きい。**半日以上生きたプロセスのピークが
  取れて低いままなら、そのとき下げてよい**
- **デプロイは約4時間おき**（この日はv7.2.0〜v7.5.0）で、半日以上生きるプロセスは出にくい。
  ピークの観測が約4時間までに限られるのはこのため
- 他のNext.jsアプリは、ヒープ上限128MB・閾値320Mでissue-deckと条件が違うため、同じ幅で下がる保証が
  無い。**ops-dashboard 1本だけをカナリアにして先に試している**（guchi-apps/ops-dashboard#291）。
  残りのアプリと新規アプリの雛形は、その結果を見て決める（#3103）

### 過去のプロセスのピークを読む

PM2は`pm_id`ごとに`~/.pm2/logs/issue-deck-out-<番号>.log`を作り、**同じ番号のファイルを再利用して
追記する**。`pm2 logs`が出すのはいま動いているプロセスだけで、`issue-deck-out.log`は存在しない。
過去のプロセスは、PM2の実行ユーザー（`github-user`）としてファイルを直接読む。

```bash
sudo su github-user -s /bin/bash -c 'cd ~/.pm2/logs; for f in $(ls -t issue-deck-out-*.log | head -5); do echo "== $f $(stat -c %y $f | cut -c1-16)"; grep -a "\[memory\]" $f | tail -20; done'
```

- **1ファイルに複数のプロセスが追記されている**。`uptime=`が小さい値へ戻った行が、次のプロセスの始まり。
  ファイルの**最後の区間**がそのファイルの最新のプロセスで、最後の行がそのプロセスの最大値
- ログは「これまでの最大値を16MB以上更新したときだけ」出るので、**最後の行から終了までのピークは、
  その値+16MB未満**と読める
- ファイルと版の対応は、ファイルの最終更新時刻とデプロイ時刻（`gh run list --workflow deploy.yml`。
  実際の入れ替えはワークフローの開始から2〜3分後）から**推定**する。ID再利用のため厳密には特定できない

### `sudo`なしでいまのプロセスを測る

`/proc`は`sudo`なしで読める。**VmHWMは起動からのピーク**で、プロセスとともに消える
（デプロイで入れ替わると失われるため、過去分は上のログを読む）。

```bash
ps -eo pid,lstart,args | grep "next-server"           # issue-deckは`next`のバージョンで見分ける
grep -E "VmRSS|VmHWM|Threads" /proc/<pid>/status
```

## 変更したときの反映

`ecosystem.config.js`の変更は`pm2 restart`では反映されず、`pm2 start <file> --env production`での
読み込み直しが必要。issue-deckのデプロイ（`.github/workflows/deploy.yml`から呼ぶVPSの`app-deploy-gate`。#4804）は毎回
`pm2 delete deploy/ecosystem.config.js`・`pm2 delete issue-deck` → `pm2 start deploy/ecosystem.config.js --env production`を実行するため、
**mainへマージしてデプロイが通れば自動で反映される**。VPS上での手作業は要らない。

## 再発したときに見るもの

RSS・VmHWM・PID・稼働時間・ホストの空きは、サブPCからSSH経由で自動計測できる（[vps-memory-probe.md](vps-memory-probe.md)。#4256）。以下の手動手順は、heap・PM2再起動数・smapsが必要なときに使う。

VPS上（PM2の実行ユーザーは`github-user`）で次を確認する。issue-deckのリポジトリ側からは分からない。

**`pm2`は必ず`github-user`として実行する。** `guchi`のまま叩くとプロセス一覧が空
（`pm2 pid issue-deck`が何も返さない）になるうえ、`guchi`用のPM2デーモンが新しく起動する
（`guchi-apps/vps`の`docs/tips.md`）。起動してしまったら`pm2 kill`で消す。

```bash
sudo su github-user -s /bin/bash -c 'pm2 describe issue-deck'   # 再起動回数・現在のメモリ
sudo su github-user -s /bin/bash -c 'pm2 logs issue-deck --lines 200 --nostream'
```

### 1. どちらの機構で落ちているか

- ログに`FATAL ERROR: Reached heap limit Allocation failed`があれば**ヒープ上限が狭い**側。
  `node_args`の`--max-old-space-size`を上げる。
- ログに異常が無いのに`restarts`だけ増えるなら**PM2が`max_memory_restart`で殺している**側。
  `pm2 describe`のメモリが閾値付近まで伸びているはず。
- どちらでもなく`journalctl -k`にOOM killerの行があるなら**VPS全体のメモリ不足**で、
  issue-deck単体の設定では直らない。

  ```bash
  sudo journalctl -k --since "-6 hours" | grep -iE "out of memory|oom-kill|killed process"
  free -m
  ```

### 2. 増え方の形（頭打ちかリークか）

**`max_memory_restart`側だったときは、閾値を上げる前に必ずこれを見る。** #1546は形を見ずに
閾値を上げたため、同じ症状が10日で再発した（#2331）。頭打ちなら閾値を上げれば終わりだが、
リークなら周期が伸びるだけになる。

プロセス自身が`[memory]`行を出す（[`src/lib/process-memory-watch.ts`](../src/lib/process-memory-watch.ts)。#2331）。
**それまでの最大値を16MB以上更新したときだけ**出るので、頭打ちなら起動直後に数行出て静かになり、
リークなら延々と行が増える。

```bash
sudo su github-user -s /bin/bash -c 'pm2 logs issue-deck --lines 500 --nostream' | grep '\[memory\]'
```

間隔と更新幅は`MEMORY_WATCH_INTERVAL_SECONDS`（既定60秒。`0`で見張りを止める）と
`MEMORY_WATCH_STEP_MB`（既定16MB）で変えられる。どちらも未設定で問題ないので、
`.env`にもGitHubのsecret/variableにも置いていない。

ログが足りない・PM2が殺した瞬間を見たいときは、外から30秒ごとに測る（10分ぶん）。
`pid`が変わった行が再起動の瞬間で、その直前のRSSが殺されたときの値になる。

```bash
sudo su github-user -s /bin/bash -c 'for i in $(seq 1 21); do PID=$(pm2 pid issue-deck); RSS=$(ps -o rss= -p "$PID" 2>/dev/null); echo "$(date +%H:%M:%S) pid=$PID rss=$(( ${RSS:-0} /1024))MB"; sleep 30; done'
```

### 3. ヒープ外が何に使われているか

`process.memoryUsage()`も`pm2 describe`も、ヒープ外の内訳までは出さない。`/proc/<pid>/smaps`の
`Rss:`をマッピング名ごとに足すと、**常駐しているネイティブライブラリが名前つきで出る**
（#3017。本番に不要なはずの`next-swc`の常駐はこれで見つかった）。

```bash
awk '/^[0-9a-f]+-[0-9a-f]+ /{name=$6; if(name=="")name="[anon]"} /^Rss:/{r[name]+=$2} END{for(k in r) if(r[k]>4096) printf "%6d MB  %s\n", r[k]/1024, k}' /proc/<pid>/smaps | sort -rn | head
```

設定を変えて比べるときは、本番ビルド（`.next`・`node_modules`・`package.json`・`public`・`.env.local`）への
シンボリックリンクと、試したい設定ファイルだけを置いた別ディレクトリを作って`next start`する。
作業中のworktreeと開発サーバーを巻き込まない。

## 値を触るときの注意

- VPSは**Next.jsが10本常駐**している（メモリは#2331時点の実測で約3.9GB。上の注記のとおり
  「2GB」は古い）。`max_memory_restart`は「暴走時の保険」であって目標値ではないが、全アプリで
  無闇に上げると保険として機能しなくなる。issue-deckだけ他8アプリ（`128MB / 320M`）より
  緩いのは、上の実測にもとづく意図的な差分。
- **閾値は「観測したピーク」ではなく「観測したピーク＋余裕」で決める。** #2331の実測ピークは
  506MBだが、画像アップロード（最大10MB）や巡回3本が重なる山はこの10分に入っていない可能性が
  ある。768Mは観測ピークに対して約1.5倍を確保した値。**その後のコード増で、反映前のピークは
  645〜741MBまで上がっていた**（#3027）。#3017の反映後は552〜570MBで、余裕は約190MBある。
- 再起動ループは通知がうるさいだけでなく、**プロセス内キャッシュが毎回空になる**
  （[`src/lib/github/issue-run-cache.ts`](../src/lib/github/issue-run-cache.ts)は
  「プロセスが入れ替わればキャッシュは空になる」前提で組んである）ため、GitHub APIの消費が増え、
  処理中のリクエストも落ちる。放置してよい種類の警告ではない。

## 実測値（#3028・Prismaのクエリエンジンを外した場合）

`generator`へ`engineType = "client"`を足し、`@prisma/adapter-mariadb`（6.19.3）を`PrismaClient`の`adapter`へ渡して
Rust製のクエリエンジンを読み込まない構成にし、#3017と同じ手順（本番ビルド・Node 24・`--max-old-space-size=256
--max-semi-space-size=8`）でサブPCのRSSを比べた。ログイン画面はDBを通らずエンジンが読み込まれないため、
**DBを2回引くだけの測定専用ルート**へ900リクエストを投げた（ルートはコミットしていない）。

| 構成 | 静置後RSS（各回） | 平均 | スレッド数（起動直後） |
| --- | --- | ---: | ---: |
| 現行（クエリエンジンあり）・3回 | 194 / 208 / 202 MB | 201 MB | 25 |
| `engineType = "client"`＋アダプタ・5回 | 192 / 173 / 184 / 193 / 196 MB | 188 MB | 11 |

読み取れること。

- **差は約10〜14MB（外れ値の173MBを除くと約10MB）で、回ごとのぶれ（現行で±7MB）の2倍程度。** 本番のRSSピーク
  （約550〜570MB）に対しては2〜3%で、`max_memory_restart`（768M）の判断を変える大きさではない
- スレッドは25本→11本に減る。エンジンが持っていた分
- **切替は見送りを提案する。** 効果が小さいうえ、次のコストがある
  - 新規依存（`@prisma/adapter-mariadb`と推移的に`mariadb`）が増える
  - `db.ts`がクライアントのバンドルへ間接的に混ざる経路が複数あり（`usage.ts`→`request.ts`→`db.ts`、
    `pull-request-auto-repair-status.ts`→`db.ts`など）、`mariadb`が`fs`・`net`を読むためTurbopackのビルドが落ちる。
    回避するには`next.config.mjs`でブラウザ向けのスタブへ差し替えるか、`db`を読む経路を切り離す必要がある
  - 接続数の上限・タイムアウト・トランザクションの挙動が変わり得る（アダプタ既定のプールは`connectionLimit`5、
    取得待ちの既定は10秒。現行のエンジンの既定とは違う）。**今回は切替を採らないため、本番相当の負荷での挙動比較はしていない**
- **接続数は両構成でそろっていない。** 現行は`DATABASE_URL`の`connection_limit`（`scripts/construct-database-url.sh`の
  `DB_CONNECTION_LIMIT`、既定3）をエンジンが解釈する。アダプタ構成ではエンジンが読まないため、アダプタの
  プール設定（`connectionLimit`）へ同じ値を明示的に渡す必要がある。今回の測定は逐次リクエストで実効接続が
  1本だったためRSSの比較には影響しないが、並行負荷での比較にはなっていない
- **切替を再検討する場合の対象**: `src/lib/db.ts`・`prisma/schema.prisma`・`next.config.mjs`に加え、引数なしで
  `new PrismaClient()`を作る`scripts/seed-ci-db.mjs`・`scripts/ci-seed-user.mjs`（アダプタ無しだとCIのシードが
  落ちる）と`scripts/construct-database-url.sh`
- 本番（認証後の画面・GitHubの応答を扱う）で同じ幅になる保証は無い。**メモリをさらに削る必要が出て、他の手段を
  使い切ったときに再検討する**。そのときは上のビルドエラーの回避から始める

## 実測値（#4255・一覧取得とリリース履歴の処理量の削減）

### 本番の観測（2026-10-10・ユーザーが本番VPSで計測）

Node 24.21.0・Next.js 16.2.12・PM2 fork 1プロセス・restarts 0・`--max-old-space-size=256 --max-semi-space-size=8`反映済み。

| 項目 | 値 |
| --- | --- |
| VmRSS | 644480kB（約629MiB） |
| VmHWM | 778060kB（約760MiB。再起動閾値768Mに近い） |
| smaps集計 | 匿名472MB・OS上のheap 71MB・Node本体58MB・Prisma 10MB・libvips 9MB |
| `[memory]`ログ | 61秒603MB・301秒623MB・661秒668MB（最後の行はheapTotal135MB・heapUsed110MB・external23MB） |

**時点・計測方式が違うため、これらを同一時点の内訳として扱わない。** リークとsharpのどちらも主因とは未確定。

### 今回の変更

- **一覧（`getIssuesForUser`）**: 本文を引くのをopenのIssueだけにした。以前は全件を`body`込みで読み、変換後に閉じたIssueの本文を捨てていたため、
  捨てる本文もDBドライバ・Prismaの結果オブジェクトとして一度ヒープに載っていた。今は本体クエリを`omit: { body: true }`にし、openの`id`と`body`だけを
  別クエリで引いて合流する（並びは本体クエリの`id asc`のまま、ETagは揺れない）。`bodies: "none"`は本文用のクエリを出さない
- **リリース履歴（`appendUnreleasedVersions`）**: 未公開タグの補完と祖先確認の同時実行数を4に制限した（以前は対象の数だけ`Promise.all`で一度に展開）。
  1タグの取得が投げても、そのタグだけを外して元の履歴と取れた分を返す

### ローカルでの比較（開発DB・5回）

`node --expose-gc`で、変更前（全件`body`込み）と変更後（`omit`＋openの本文）の一覧取得を同じ順で5回測った。開発DBは57件（open 42件・本文計3,126文字）しかなく、
**どちらも約6〜8ms・ヒープ増分約0.8〜1MBで、ぶれに埋もれて差は出なかった**。本番相当の削減量はこの規模では測れないため、**ここでは削減量を主張しない**。
削れる量は「閉じたIssueの本文の合計サイズ × 一覧を引く回数」で決まる。

### sharp/libvipsの調査

- `src`からsharpを直接importしている箇所は無い（`next.config.mjs`に`images`設定も無い）。`node_modules/.pnpm`にあるのはNext.jsが同梱する`sharp@0.34.5`
- 本番のsmapsにlibvips 9MBが見えるのは、画像最適化が必要になったときにNextがロードしたことを示すだけで、画像処理が実行されたことや主因であることは示さない。
  `next/image`はこのリポジトリでは使っておらず、画像取り込みは`/api/issues/image-extract`（Claudeへ渡す経路）
- **結論**: 今回は経路の確認にとどめ、コードは変えない

### 本番反映後の確認（未実施）

PRのマージだけでは検証完了としない。デプロイ後に次を記録する（手作業Issueで追跡）。

- `pm2 jlist`の`restart_time`（0のままか）
- `grep '\[memory\]'`の起動後61秒・301秒・661秒の行と、`VmRSS`・`VmHWM`（上の表と同じ手順）
- `GET /api/issues`・リリース履歴の応答時間（複数回）

## 実測値（#5214・リリース履歴のiOS配布runの切り離し）

2026-11-04にサブPCから個人トークンで測った値（本番VPSの値ではない）。

| 取得 | 1回あたり |
| --- | --- |
| `releases?per_page=20` | 約0.5秒・約60KB |
| `matching-refs/tags/v` | 約0.4秒・最大161KB |
| iOS配布run（`per_page=100`） | 約2.5〜3.3秒・最大約1MB |
| 同（`per_page=30`） | 約1〜2秒・約445KB |
| 同（条件付きGETの304） | 約2〜2.4秒 |

run一覧の本文はヒープに残さず、必要な項目だけを覚える（`lib/github/ios-release-status.ts`）。
本番での応答時間は未計測で、反映後に一覧と`ios-status`の両方を確かめる。

## リリース履歴の先出し表示と段階取得（#5230）

画面を開いてから一覧が出るまで、全リポジトリのGitHub取得（`fetchReleasesBackTo`＋`appendUnreleasedVersions`）を待ち切っていた。次の2つで、開いた直後に出るようにした。

- **（#5392）写しを正とし、鮮度（15分）内はGitHubを呼ばない。** `release-history`・`unchecked-count`は`loadReleaseHistoryFromCache`を通り、無い・古い・`?refresh=1`のリポジトリだけ取り直す。Webhook`release`と項目チェック保存でも写しを更新する（詳細は`docs/release-check-github-sync.md`）。
- **前回の取得結果を先に出す。** `release-history`が取得できたリポジトリぶんを`ReleaseHistoryCache`（リポジトリごとに1行。正はGitHubで、ここは写し）へ残し、`release-history/cached`（GitHubを呼ばない）がそれを返す。写しはユーザーに依らないため、読むときは本体と同じ母集団（`findReleaseHistoryRepositories`）に絞る。確認の記録（`ReleaseCheck`）は写さず毎回DBから読む
- **最新は2本に分けて並行して取る。** `?scope=targets`（動作確認の対象にしたリポジトリ）と`?scope=others`。初期表示の「未確認のリリース」は確認対象からしか出ないため、1本目が届いた時点で初期表示は最新になる。画面は応答の`repositories`に含まれるリポジトリの分だけを差し替え（`mergeReleaseHistoryByRepository`）、取得に失敗したリポジトリは前回の値を残す。失敗した確認対象（応答の`failedRepositories`）が残る間は最新とみなさず`stale`のまま確認操作をロックする（#5234）
- 前回の値を出している間（`freshness: "stale"`）は確認のボタン・チェックを押させない（項目チェックの正はGitHub本文で、古い本文に対して押させないため）

遅さの内訳は手元で測れない（worktreeの開発DBには接続先が無い）。各scopeの応答に`Server-Timing`（`github`・`total`）を付け、`[GET /api/repositories/release-history] scope=... total=...ms slowest=...`のログに遅いリポジトリ上位3件を出しているので、本番ではそれで分割の効果と遅いリポジトリを確かめる。

## 実測値（#6513・一覧取得を500件ずつに分ける）

### 本番の観測（2026-12-27）

画面を使っている15分の間に、本番プロセスのPSSが332MBから611MBへ増えた。`getIssuesForUser`はclosedを含む全Issueを
ラベル・リポジトリ込みの1回の`findMany`で読んでおり、`GET /api/issues`は画面を開いている間10秒ごとに呼ばれる
（304を返す周回でもETagのために全件を読む）。ローカルで同じ増え方（ヒープ外が増え、処理後も戻らない）を再現した。
**本番の増加の原因がこの処理だけだとは確定していない。**

### 今回の変更

本体クエリを`id`昇順の500件ずつ（`ISSUE_LIST_BATCH_SIZE`）にし、バッチごとに表示用の形へ変換して生の行を手放す。
全件を読み終えたあとに要る情報（手作業のホスト適用状況・計画レビュー待ち）は、対象の行の必要な項目だけをバッチの中で集める。
次のバッチは`id > 直前の末尾`で引く。Prismaの`cursor`は、カーソルの行が読み取りの途中で削除されると以降が空になる。
読み取りが複数回に分かれるので、途中の追加・更新が混ざることはある（次のポーリングで揃う）。

### ローカルでの比較（Node 24.18.0・別DBに架空のIssue 6,000件）

`--max-old-space-size=256 --max-semi-space-size=8`。ラベル4件ずつ・openは30件・1リポジトリ。一覧の取得とETagの計算を
20回繰り返して5秒置いた後のRSS。Next.jsは通さず関数を直接呼び、各3回測った。変更前後でETagと内容のハッシュは一致した。

| 方法 | 静置後RSS | ピーク | heapTotal | 1回の時間（中央値） |
| --- | ---: | ---: | ---: | ---: |
| 変更前（1回で全件） | 798〜842MB | 867〜936MB | 142〜145MB | 758〜776ms |
| 変更後（500件ずつ） | 272〜295MB | 285〜302MB | 61〜88MB | 1,008〜1,014ms |

読み取れること。

- 静置後のRSSは約3分の1になった。増えていたのはほぼヒープ外で、heapTotalの差は小さい
- **1回の取得は約0.25秒（約3割）遅くなる。** 本番の応答時間は反映後に確かめる
- 絶対値はデータの中身と計測方法で変わる。起票時の試作（Node 22.24.0）は、同じ6,000件で現状589〜598MB・500件ずつ199MBだった

### 見送ったもの

- closedを一覧から外す・304の判定を全件の読み取りなしで行う（効果は大きいが、検索や更新検知の挙動に影響する）
- `MALLOC_ARENA_MAX=2`: #3017の見送りはDBを通らないログイン画面だけの測定による。起票時の試作では、
  1回で全件読む形には効く（589〜598MB→437〜445MB）が、500件ずつにすると差は小さい（199MB→186MB）
- `max_memory_restart`の引き下げ: 先に下げると再起動ループになり得る（#1546・#2331）

### 本番反映後の確認

- `[memory]`ログのRSSのピークを、反映前のプロセスと比べる（手順は上の「過去のプロセスのピークを読む」）
- `GET /api/issues`の応答時間が悪化していないこと
- MariaDBのメモリ使用量にも変化があるか（同じ読み取りが影響している可能性があるが、未検証）

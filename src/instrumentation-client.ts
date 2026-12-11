import { installFetchRetry } from "@/lib/install-fetch-retry";

// 画面の描画より前に実行されるファイル（Next.js）。`useEffect`で包むと、子の部品の
// effectが先に動き、画面を開いた直後の読み込みに再試行が掛からない（#6180）
installFetchRetry();

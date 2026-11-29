# 同時ビリヤード

ターンのないビリヤード。あなたとCPUが同時に、好きなときに突ける。自分の色の球を先に5つ落とした方が勝ち。

- 操作：白球の近くから引っ張って離す（引くほど強い）。いっぱいまで引いて待つとスマッシュ
- 技：スマッシュ／連続IN（3秒以内に続けて落とすと待ち時間なし）／白球アタック（相手の白球に強く当てるとしびれる）
- `index.html` で動く（エンジンなし・Canvas・Web Audio）。効果音は `sfx/`（Freesound の CC0 素材。出典は `sfx/SFX_LICENSES.md`）
- `worker.js`：最高連勝ランキング（`/api/rank`）と試合数の集計（`/api/play`）、集計ページ（`/stats`、合言葉は Cloudflare の Secret `ADMIN_KEY`）
- 計算部分は `/*SIM-START*/`〜`/*SIM-END*/`（DOM を使わないので Node で自動対戦できる）

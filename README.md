# STEELWAKE

**Hold the strait. Break the citadel.** — ブラウザで遊べるフォトリアル 3D の海戦シージ・ストラテジー。

▶ **Play:** https://github30.github.io/opus55-bnw/

STEELWAKE は、2 つの沿岸要塞が海峡をはさんで向き合うレーン制圧型のリアルタイムストラテジーです。
軍艦・潜水艦・航空機を生産して前線に送り、要塞を強化し、特殊攻撃で戦況を動かして、敵（Ember Armada）の要塞を破壊します。
名前・勢力・ユニット・要塞・UI・効果音・BGM はこのプロジェクトのオリジナルで、3D モデル・テクスチャ・フォントはすべてコードで生成しています。例外として、勝利時・敗北時の楽曲（`public/audio/win.m4a` / `lose.m4a`）はオーナーが用意したファイルです。
左の陣地（プレイヤー側）には台湾（中華民国）の国旗、右の陣地には中華人民共和国の国旗が掲げられています。

## 特徴

- **フォトリアル 3D**: three.js（WebGL2）。物理ベースの空と大気、Gerstner 波の海面、水面反射、断面で見える海中（潜水艦・魚雷・光の筋）、ボリュームクラウド、PBR のハイポリゴン艦艇と航空機、ACES トーンマッピング、ブルーム、SMAA。天候と時間帯は夜明け・昼・曇天・夕暮れ・嵐・夜など。
- **ゲーム内容**: キャンペーン 12 ステージ、スカーミッシュ（難易度 5 段階）、13 種類のユニット（水上艦 6・潜水艦 2・航空機 4・空母から発艦するドローン 1）、要塞アップグレード、特殊攻撃。速度 1×/2×/3×、一時停止。
- **操作**: マウス・タッチ・キーボードに対応（ドラッグ/ピンチでカメラ、数字キーと文字キーで生産）。
- **PWA**: インストール可能、オフラインで遊べる、プレイ開始時に横画面フルスクリーンへ自動切り替え（API が使えない端末では CSS で回転）。
- **5 言語**: 日本語・English・中文・한국어・Tiếng Việt。国旗付きドロップダウンで切り替え、初期値はブラウザの言語。
- **ライト/ダークテーマ**、OGP、構造化データ（JSON-LD）、sitemap、hreflang、`llms.txt` / `llms-full.txt`。
- **オンラインランキング**: 戦闘が終わるたびに勝敗とスコアを自動登録し、ステージ／難易度ごとの順位を表示（Cloudflare Workers + D1、`ranking/`）。保存するのは指揮官名・ランダムなプレイヤー ID・戦績のみで、アカウントや IP アドレスは保存しません（レート制限用に日ごとのソルト付きハッシュのみ）。
- **品質の自動調整**: 端末性能に合わせて Low/Medium/High/Ultra を選び、動的解像度でフレームレートを保ちます。

## 開発

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run typecheck
```

```bash
BASE_PATH=/opus55-bnw/ SITE_URL=https://github30.github.io/opus55-bnw/ npm run build
```

ビルドは `vite build` のあと `scripts/postbuild.mjs` が各言語ページ（`/ja/` `/zh/` `/ko/` `/vi/`）、sitemap、robots、llms.txt、404、Service Worker を書き出します。
`main` と作業ブランチへの push で GitHub Actions（`.github/workflows/deploy.yml`）が GitHub Pages にデプロイします。

### 便利なスクリプト

| コマンド | 内容 |
| --- | --- |
| `npx tsx scripts/simtest.ts --seeds=2` | シミュレーションのバランス検証（AI 同士の対戦） |
| `npx tsx scripts/audiotest.ts` | 手続き生成オーディオのオフライン検証 |
| `npx tsx scripts/lighthouse.ts` | ビルド済み `dist` に Lighthouse を実行 |
| `npx tsx scripts/render-assets.ts` | 実際のゲーム画面からヒーロー画像・OG 画像・PWA スクリーンショット・ユニットのサムネイルを生成 |
| `npx tsx scripts/icons.ts` | アプリアイコンとファビコンを生成 |

`dev/*.html` は各モジュールのサンドボックスです（海洋環境、艦艇、ユニット、要塞、エフェクト、HUD、オーディオ、静止画キャプチャ）。

## 構成

```
src/landing/   静的ランディングページ（Lighthouse 最適化、ゲーム本体は遅延読み込み）
src/i18n/      辞書（ランディング / ゲーム）、国旗アイコン、言語メニュー
src/app/       ゲーム本体の統合（GameApp、カメラ、入力、設定、進行状況、PWA/全画面）
src/game/      決定論的シミュレーションと AI（描画に依存しない）
src/render/    エンジン、海洋・空・海中、艦艇/潜水艦/航空機モデル、要塞、エフェクト
src/ui/        HUD とメニュー
src/audio/     Web Audio による効果音・環境音・音楽の手続き生成、勝敗時の楽曲再生
ranking/       ランキング API（Cloudflare Worker + D1、deploy.sh）
scripts/       ビルド後処理、アセット生成、検証
docs/DESIGN.md 設計ドキュメント
```

## Third-party

three.js — © three.js authors, MIT License.

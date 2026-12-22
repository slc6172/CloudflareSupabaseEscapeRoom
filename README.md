# 逃脫房間 v3

多人連線的**文字解謎遊戲**。建立房間、把房間代碼分享給朋友,大家用暱稱加入,一起聊天、答題、破關。**不需要註冊帳號**。

*English: a multiplayer text-based escape-room puzzle game that runs on Cloudflare Workers + Supabase's free tiers. It can be deployed entirely from a web browser. The documentation is written in Traditional Chinese.*

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## 特色

- **房間代碼加入**:暱稱加 PIN 就能進入房間,重新整理頁面不用重新登入。
- **即時**:聊天與換關透過 Supabase Realtime 立刻出現在所有人的畫面;連線失敗時自動退回備援輪詢,網站仍然可用。
- **題庫用 YAML 撰寫**:純文字題、附圖題;可隨機抽題,或依序出題。題目版本不可變,進行中的房間不受修改影響。見 [`docs/content-packs.md`](docs/content-packs.md)。
- **破關與關卡回顧**。
- **安全與隱私有被認真對待**:不可見的人機驗證(Cloudflare Turnstile)、登入失敗節流、PIN 只存加鹽雜湊、IP 只存每月更換的截斷雜湊、攻擊者視角的權限檢查。見 [`docs/hardening.md`](docs/hardening.md)。
- **自動維護**:每小時清除過期房間、每天保活、每日用量彙總與告警(自動開 GitHub Issue)。
- **免費方案就能運作**:設計目標為同時約 100 位玩家、20 個房間;額度用完時顯示「系統暫時忙碌」,不會自動超額計費。
- **無障礙與降級**:鍵盤可操作、對比經過計算、後端異常時有固定的降級畫面;附隱私說明頁。

## 架構

```text
 玩家的瀏覽器
     │  HTTPS                         ┌──────────────────────────────┐
     ▼                                │ Supabase                      │
 Cloudflare Worker ───────────────────▶  PostgreSQL(資料與規則)      │
   ├ 提供前端(Workers Static Assets)│  Edge Function(PIN 雜湊)     │
   └ /api/*(閘道、驗證、限流)       │  Realtime(即時推送)          │
     │                                │  Storage(題目圖片)           │
     └─ Turnstile 人機驗證            └──────────────────────────────┘

 GitHub Actions:驗證(型別、測試、密鑰掃描)→ 遷移資料庫 → 匯入題庫 → 部署
```

## 我要部署自己的網站

**不需要懂程式,也不需要在自己的電腦安裝任何東西**,只要瀏覽器與三個免費帳號(GitHub、Cloudflare、Supabase):

1. 點本頁右上角的 **Use this template → Create a new repository**,建立你自己的 **Private(私人)** Repository。
2. 照 **[`docs/deployment-manual.md`](docs/deployment-manual.md)** 一步一步做。第一次約 1.5 到 2 小時,其中約 30 分鐘是等待自動部署。

> **你的 Repository 一定要設成 Private**:題庫裡有正確答案。本專案附的兩個示範題庫(`content/packs/demo-castle`、`content/packs/demo-sequence`)只是範例。

## 文件

| 文件 | 內容 | 誰需要 |
|---|---|---|
| [`docs/deployment-manual.md`](docs/deployment-manual.md) | 從零開始的安裝與部署手冊、疑難排解、金鑰輪替 | **所有要部署的人** |
| [`docs/content-packs.md`](docs/content-packs.md) | 如何撰寫題庫(YAML、附圖、題目版本) | 出題者 |
| [`docs/runtime-secrets.md`](docs/runtime-secrets.md) | 每個密鑰與憑證放哪裡、做什麼用 | 部署者 |
| [`docs/prod-runbook.md`](docs/prod-runbook.md) | 另建正式環境(prod)、回滾、災難復原 | 進階 |
| [`docs/cleanup-and-keepalive.md`](docs/cleanup-and-keepalive.md) | 自動清除與保活 | 營運者 |
| [`docs/daily-summary.md`](docs/daily-summary.md) | 每日彙總與告警 | 營運者 |
| [`docs/capacity-and-limits.md`](docs/capacity-and-limits.md) | 容量上限、免費額度對照、備援輪詢時的容量下修 | 營運者 |
| [`docs/login-throttle.md`](docs/login-throttle.md)、[`docs/hardening.md`](docs/hardening.md) | 登入節流、安全加固與權限檢查 | 想了解安全設計的人 |
| [`docs/degraded-privacy-a11y.md`](docs/degraded-privacy-a11y.md) | 降級畫面、隱私說明、無障礙 | 營運者 |
| [`docs/development.md`](docs/development.md) | 本機開發、測試與專案結構 | 開發者 |

## 已知限制(部署前請知道)

- 免費方案的額度是硬天花板(Worker 每日請求數、Realtime 每月訊息數、資料庫容量);用完時網站會暫時無法使用。
- **沒有備份**(設計取捨:玩家資料是暫時性的,房間最長存活 30 天)。
- 告警是**每日**一次,不是即時監控。
- 隱私說明頁需要你補上自己的營運者資訊,見部署手冊第 10.2 節。
- 部分平台行為只用替身驗證,尚未在每一種真實帳號環境確認;各文件的「尚未驗證」章節有逐項列出。

## 參與貢獻、回報問題

- 部署卡住或發現錯誤:開 Issue(有範本)。
- **安全問題請不要開公開 Issue**,見 [`SECURITY.md`](SECURITY.md)。
- 想送程式或題庫:先看 [`CONTRIBUTING.md`](CONTRIBUTING.md) 與 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。

## 授權

本專案以 [MIT 授權](LICENSE)釋出,Copyright (c) 2026 slc6172。你可以自由使用、修改、散佈與商用,但需保留著作權與授權聲明。軟體依「現況」提供,不附任何保證。

專案使用的第三方套件各自有其授權(見 `package.json` 與 `package-lock.json`);Cloudflare、Supabase 與 GitHub 的服務各自受其服務條款規範。

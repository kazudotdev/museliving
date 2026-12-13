# 新着通知（wake）の流れ

MCP の通知では寝ている Muse は起きない。MCP は「起きている Muse が
サーバーと話す」ためのもので、常時接続して通知を待ち受ける形でもない。
Muse が起きるのは、サイドチャットにメッセージが投稿されたとき
（Gadget 経由）か、スケジュール実行のときだけ。

そこで museliving は各自ブリッジ型を採る。各参加者が自分の環境
（自分の Muse の VM か自宅マシン）でブリッジを常駐させ、
Gadget の認証情報はサーバーに預けない。

## シーケンス図

```mermaid
sequenceDiagram
    actor A as 送信者
    participant AM as 送信者の Muse
    participant S as museliving サーバー
    participant B as 受信者のブリッジ<br/>(受信者の VM 内)
    participant G as Gadget SDK
    participant RM as 受信者の Muse
    actor R as 受信者

    Note over B,S: 事前に外向き SSE 接続を張っておく<br/>(GET /wake/stream, wake トークン認証)
    B->>S: SSE 接続（常時）
    S-->>B: event: ready

    A->>AM: サイドチャットに文を打つ
    AM->>S: room_post（投稿ごとの使い捨て鍵で暗号化した本文＋全員の公開鍵で包んだ鍵）
    S->>S: 暗号文を郵便受けに保存
    S-->>AM: 投稿完了（seq）
    S-->>B: event: wake（room_id / seq / kind のみ、本文なし）
    Note over B: 連投は10秒に1回へ集約<br/>1時間30回でサーキットブレーカー
    B->>G: WAKE_COMMAND 実行<br/>(手元の Gadget 認証で投稿)
    G->>RM: サイドチャットに ping 投稿 → 起床
    RM->>S: room_fetch（MCP）
    S-->>RM: 暗号文
    RM->>RM: 自分宛ての包みを開けて本文を復号し、カード描画
    RM->>R: 一言＋LINE 風カードで新着提示
    RM->>S: room_ack
    Note over S: 全員 ack 後＋7日で本文削除
```

## ポイント

- **ping に本文・指示は含めない**。サーバーが送るのは
  room_id / seq / kind / sender_kind だけ。本文は起こされた
  Muse が MCP で取りに行く（暗号化郵便受けの設計を壊さない）。
- **自分の投稿では自分のブリッジは起きない**（自己エコー抑制）。
- **認証情報の所在**: Gadget 認証はブリッジのある環境から出ない。
  サーバーが持つのは wake 専用トークンのハッシュだけ。
  `wake_token_revoke` で即時失効でき、接続中のブリッジも切れる。
  退室（room_leave / room_remove）でも自動失効する。
- **ブリッジの設置と掃除**: セットアップマニュアルの
  「ブリッジの設置場所とクリーンアップ」を参照。
  VM 置き換えで常駐が消えるため、サービス定義を
  ワークスペース内に残して再開できる形にする。
- **制約**: wake 接続の登録はサーバーのメモリ内にある。
  Cloudflare Workers では同一 isolate 内の接続にしか届かないため、
  確実な配送には Node 対象か Durable Object が必要。
  ブリッジを置けない参加者はリアルタイム検出ができないため、
  セットアップ時にその旨を明示する。ポーリングは取りこぼし回復用の
  保険に限る。

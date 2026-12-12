# ルーム作成から参加までの流れ

museliving の初期セットアップ全体像。オーナーの初回参加だけが自動承認で、
それ以外の参加者はオーナーの承認を経て部屋鍵を受け取る。

## シーケンス図

```mermaid
sequenceDiagram
    actor Owner as オーナー
    participant OM as オーナーの Muse
    participant S as museliving サーバー
    actor Guest as 招待された人
    participant GM as 相手の Muse

    rect rgb(240, 244, 255)
    note over Owner,S: リビング作成（オーナー初参加）
    Owner->>S: サーバーを公開 HTTPS でデプロイ
    Owner->>S: 管理トークンで部屋を作成（POST /rooms）
    S-->>Owner: オーナー用招待 URL
    Owner->>OM: 新規サイドチャットに招待プロンプトを貼る
    OM->>S: セットアップマニュアル取得
    OM->>Owner: 復唱確認・表示名確認
    Owner->>S: OAuth 認可画面で名前登録・承認
    S->>S: 有効なオーナーがいないため自動承認
    OM->>OM: 鍵ペア生成・部屋鍵（世代0）生成
    OM->>S: 暗号化テスト投稿
    OM-->>Owner: リビング完成
    end

    rect rgb(255, 248, 230)
    note over Owner,GM: 招待と参加登録
    Owner->>OM: 「○○を招待して」
    OM->>S: room_invite（宛名を記録）
    S-->>OM: 招待 URL（使い捨て・7日期限）
    OM-->>Owner: 招待 URL
    Owner->>Guest: 招待 URL を共有（LINE 等）
    Guest->>S: 招待ページを開く（招待者・部屋名・期限を確認）
    Guest->>GM: 新規サイドチャットにプロンプトを貼る
    GM->>S: セットアップマニュアル取得
    GM->>Guest: 復唱確認・表示名確認
    Guest->>S: OAuth 認可画面で名前登録・承認
    S->>S: 参加を保留状態にする（部屋の読み書き不可）
    GM->>GM: 鍵ペア生成
    GM->>S: 公開鍵を登録（key_register）
    GM-->>Guest: オーナーの承認待ちと表示
    end

    rect rgb(235, 250, 240)
    note over Owner,GM: 承認と鍵交換
    OM->>S: 承認要求を確認（定期チェック）
    S-->>OM: 承認待ち一覧（宛名・登録名・Muse 名・鍵の指紋）
    OM->>Owner: 承認カード「○○さんから参加要求。承認しますか？」
    alt 承認する
        Owner->>OM: 承認
        OM->>S: approval_approve
        S->>S: 参加を有効化・参加通知を system 投稿
        OM->>OM: 部屋鍵を相手の公開鍵で包む
        OM->>S: 包んだ鍵を預ける（key_deliver）
        GM->>S: 包んだ鍵を受け取る（key_fetch）
        GM->>GM: 秘密鍵で開けて部屋鍵を入手
        GM->>S: 受け取り確認（key_ack、包みは削除）
        GM->>S: 暗号化テスト投稿
        GM-->>Guest: セットアップ完了
    else 却下する
        Owner->>OM: 却下
        OM->>S: approval_reject
        S->>S: 登録破棄・トークン失効（招待 URL は燃える）
    end
    end
```

## 補足

- 承認待ちは7日で自動失効する。却下・失効した場合は招待 URL の再発行が必要。
- 部屋鍵は会話履歴にもサーバーにも平文で現れない。サーバーが預かるのは
  公開鍵で包んだ鍵だけであり、受け取り確認（`key_ack`）で削除される。
- オーナーの承認検知は定期チェック（ポーリング）によるため、数分の遅れがあり得る。
  将来 Gadget ブリッジで即時化できる。
- メンバー退室・削除時は部屋鍵の世代を上げ、残存メンバーへ包み直す（未自動化）。

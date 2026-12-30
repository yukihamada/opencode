# Sente Persistent

長い依頼を一つの会話で進めます。作業の区切りごとに、判定用モデルが依頼と結果を照合します。必要な作業が残っていれば続きを実行し、達成したと判定したら根拠と推定費用を残して終了します。判定には誤りもあり得るので、依頼に確認手順を含めてください。

## 対話画面で使う

```text
/persistent 失敗したテストを直し、同じテストを再実行して結果を示して
```

入力欄の `∞ /persistent` からも始められます。`/persistent` だけ入力すると次の依頼に適用され、送信前なら `/persistent off` で通常入力に戻ります。`/persistent -- clear` のように `--` を挟むと、制御語も依頼文になります。

| やりたいこと | 操作 |
| --- | --- |
| 条件を追加・変更する | 実行中に「モバイル表示も確認して」のように入力 |
| 経過を読む | `/persistent status` か入力欄の状態表示を選択 |
| 一時停止する | `/persistent pause`、`止めて` または一時停止ボタン |
| 同じ依頼を再開する | 同じ会話で `/persistent resume`。停止中の普通の入力は単発の会話 |
| 依頼を入れ替える | `/persistent clear` で継続を解除し、新しく依頼。会話と既に行った作業は残る |

```text
/persistent --for 30m --budget 1 --max-rounds 6 --every 5m ビルドが終わったら成否と、失敗した場合は原因を報告して
```

最初に一度確認し、未完了なら次の確認まで5分休みます。待機中にこのタスクのためのモデル呼び出しはありません。追加指示が届けばすぐに作業へ戻ります。`--every` は10秒以上、残り時間未満です。通常の継続では同じ未達理由が3回続くと停止します。`--every` を指定する場合は状態が変わらなくても次の確認まで待ち、期限・予算・回数で止まります。`/loop` と同じ会話での重複実行は避けてください。

回答が出た後の「判定中」は、実行結果と依頼を照合している時間です。ここでも追加指示を送れます。判定が終わると、完了の記録、次の作業、待機、一時停止のいずれかに切り替わります。

## 上限と承認

- 既定の期限は開始から24時間。`--for` は1秒から24時間までで、停止中も時計は進みます。`/persistent resume --for 1h` で再開時点から1時間に設定できます。
- 既定の推定予算は3米ドル、自動継続は初回の作業とは別に20回まで。`SENTE_GOAL_BUDGET_USD` と `SENTE_GOAL_MAX_ROUNDS` で既定を変更できます。上限の変更は `/persistent resume --budget 4 --max-rounds 25` のように新しい**累計**で指定します。継続回数は1〜200回で、累計200回に達すると同じ依頼は再開できません。
- 作業・子タスク・判定などの記録額を基に実行の区切りで確認します。直前のリクエストで予算を超えたり、単価が未登録のモデルで費用を計上できなかったりします。請求上限が必要な場合はプロバイダーでも設定してください。
- 判定には `agent.goal.model` または利用可能な小型モデル（`small_model` で指定可能）を使います。依頼や作業の抜粋をそのモデルに送るため、外部サービスの利用可否と費用を確認してください。モデルが使えない場合や判定に失敗した場合は一時停止します。
- 許可の範囲はそのままです。ツールの操作が拒否された場合や質問を閉じた場合、次の作業や判定へ進まずに一時停止します。通常の指示やコメントは承認操作の代わりにはなりません。
- 作業中は Sente のプロセスを起動しておきます。再起動後に自動で処理が走ることはありません。元の会話を開いて進捗を確かめ、明示的に再開してください。同じ依頼を複数のプロセスから同時に実行できません。

## Command line

```sh
sente run --persistent "Fix the failing tests, run them again and report the result" --persistent-for 1h --goal-budget 2 --goal-max-rounds 8
sente run --persistent "Report the result when the build finishes" --persistent-every 5m --format json
sente run --session "$SESSION_ID" --persistent-status
sente run --session "$SESSION_ID" --persistent-resume
```

Keep the process open. Use `--format json` for a `goal` event with the session ID, status, review reason, usage, deadline and next step when available. Set `SESSION_ID` to that session ID. A completed task exits 0. An unmet goal exits 8. Command and transport errors can have other exit codes. A successful status query exits 0 without running the task. Use the original session to steer work.

Pauses and restarts preserve the deadline and recorded usage. To extend a limit explicitly, add `--persistent-for 1h`, `--goal-budget 4` or `--goal-max-rounds 25` to the resume command. Money and continuation counts are totals. Model reviews consume usage. Recorded costs depend on pricing and can overshoot on the final request. Existing permission rules still apply.

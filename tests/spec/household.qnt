// 2 人が同じバイト列を送信する。原本 2 件とサムネイル 1 件の予約分だけ空きがある。
// サムネイルなしで確定すると、その予約枠を解放する。
module household {
  // 0 未登録、1 予約済み、2 パート検証済み、3 非公開、4 共有中
  var a: int
  var b: int
  var free: int
  var grants: Set[str]
  var event: { member: str, op: str, status: int }

  pure def pending(n: int): bool = n == 1 or n == 2
  pure def cost(n: int): int = if (n == 0) 0 else if (pending(n)) 2 else 1

  action init = all {
    a' = 0, b' = 0, free' = 3,
    grants' = Set(),
    event' = { member: "a", op: "init", status: 0 },
  }

  action send(member: str, op: str): bool = {
    val old = if (member == "a") a else b
    val reserve = op == "start" and old == 0 and free >= 2
    val commit = op == "finish" and old == 2
    val remove = op == "remove" and old >= 3
    val updated = if (remove) 0 else if (reserve) 1
      else if (op == "put" and old == 1) 2
      else if (commit or (op == "revoke" and old == 4)) 3
      else if (op == "share" and old == 3) 4
      else old
    val status = if (op == "start") (if (old == 0 and not(reserve)) 507 else 200)
      else if (op == "remove") (if (remove) 204 else 404)
      else if (op == "foreign") 404
      else if (op == "share" or op == "revoke") (if (old >= 3) 204 else 404)
      else if (op == "corrupt") 422
      else if (op == "finish") (if (old >= 2) 200 else 409)
      else if (old == 1) 200 else 409
    all {
      old != 0 or op == "start",
      op != "corrupt" or old == 1,
      a' = if (member == "a") updated else a,
      b' = if (member == "b") updated else b,
      free' = if (reserve) free - 2 else if (commit or remove) free + 1 else free,
      grants' = if (op == "share" and old >= 3) grants.union(Set(member))
        else if (op == "revoke" or remove) grants.exclude(Set(member)) else grants,
      event' = { member: member, op: op, status: status },
    }
  }

  action step = {
    nondet who = Set("a", "b").oneOf()
    nondet op = Set("start", "put", "corrupt", "finish", "share", "revoke", "foreign", "remove").oneOf()
    send(who, op)
  }

  val capacity = free >= 0 and free + cost(a) + cost(b) == 3
  val visibility = (grants.contains("a") == (a == 4)) and (grants.contains("b") == (b == 4))

  run boundaryTest = init.then(send("a", "start")).then(send("a", "corrupt"))
    .then(send("a", "share")).then(send("a", "start")).then(send("b", "start"))
    .expect(event.status == 507).then(send("a", "put")).then(send("a", "finish"))
    .then(send("a", "share")).then(send("b", "start")).expect(b == 1)
    .then(send("a", "start")).then(send("b", "finish")).then(send("b", "put"))
    .then(send("a", "revoke")).then(send("b", "finish")).then(send("b", "share"))
    .then(send("a", "share")).then(send("b", "foreign")).expect(a == 4 and b == 4)
    .then(send("b", "revoke")).expect(a == 4 and b == 3)
    .then(send("a", "remove")).expect(a == 0 and b == 3 and free == 2)
    .then(send("a", "start")).expect(a == 1 and b == 3 and free == 0)
    .then(send("a", "remove")).expect(event.status == 404)
}

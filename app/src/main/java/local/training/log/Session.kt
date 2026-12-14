package local.training.log

val platePounds=listOf(14,29,43,57,72,86,100,114,129,143,157,172,186,200,215,229,243,257,272)
fun plateKg(level:Int)=java.math.BigDecimal.valueOf(level.coerceIn(1,19)*65L,1).stripTrailingZeros().toPlainString()
fun plateLevel(value:String?)=value?.toIntOrNull()?.coerceIn(1,19) ?: 1
fun dayPlanKey(day:Long,kind:String)="dayPlan/$day/$kind"
fun Screen.dailyPlan(day:Long,kind:String)=prefs[dayPlanKey(day,kind)]?.let(::planItems) ?: template(kind)
fun JournalDao.stashDraft(w:Workout) {
    w.exercise?.let {put(Setting("draft/${w.id}/$it","${w.kg}|${w.reps}"))}
}
fun JournalDao.begin(s:Screen,key:String?=null,now:Long=System.currentTimeMillis()) {
    if(active()!=null)return
    val day=dayAt(now)
    val kind=s.kind(day)
    val plan=s.dailyPlan(day,kind)
    start(Workout(started=now,kind=kind,plan=encodePlan(plan)))
    (key ?: plan.firstOrNull()?.key)?.let {selectExercise(active()!!,it)}
}
fun SetRest.settled(now:Long,reason:String):SetRest {
    if(outcome!=null)return this
    val end=minOf(now,deadline)
    return copy(actual=((end-recordedAt).coerceAtLeast(0)/1000).toInt(),
        outcome=if(now>=deadline)"到点" else reason,skipped=now<deadline && reason=="跳过")
}
fun JournalDao.expireRest(now:Long) {
    val w=active() ?: return
    if(w.deadline==0L || now<w.deadline)return
    latestRest(w.id)?.let { updateRest(it.settled(now,"到点")) }
    update(w.copy(deadline=0))
}
fun JournalDao.recordSet(w:Workout,expected:Int,now:Long=System.currentTimeMillis()) {
    recordValues(w,expected,w.kg,w.reps,now)
}
fun JournalDao.recordValues(w:Workout,expected:Int,weight:String,reps:Int,now:Long=System.currentTimeMillis()) {
    if(reps<=0)return
    val live=active() ?: return
    val key=w.exercise ?: return
    if(live.id!=w.id || live.exercise!=key)return
    val rows=entries(w.id)
    if(rows.count {it.exercise==key}!=expected)return
    val pin=pref("pin/$key")=="1"
    val level=plateLevel(pref("level/$key"))
    val kg=if(pin)plateKg(level) else kilograms(weight) ?: return
    latestRest(w.id)?.let { prev ->
        updateRest(prev.settled(now,"提前记组").copy(interval=((now-prev.recordedAt)/1000).coerceAtLeast(0)))
    }
    val planned=pref("rest/$key")?.toIntOrNull()?.coerceIn(1,86400) ?: 90
    record(Entry(w.id,key,expected+1,kg,reps,exercises().first {it.name==key}.muscle))
    val rest=SetRest(w.id,key,expected+1,now,planned)
    insertRest(rest)
    if(pin)put(Setting(plateKey(rest),level.toString()))
    update(live.copy(kg=if(pin)live.kg else kg,reps=reps,deadline=rest.deadline))
}
fun JournalDao.adjustRest(expected:SetRest,extend:Boolean,now:Long=System.currentTimeMillis()) {
    val w=active() ?: return
    val r=latestRest(w.id) ?: return
    if(r!=expected || r.outcome!=null)return
    if(now>=r.deadline){expireRest(now);return}
    if(extend){
        val next=r.copy(added=Math.addExact(r.added,15))
        updateRest(next);update(w.copy(deadline=next.deadline))
    } else {
        updateRest(r.settled(now,"跳过"));update(w.copy(deadline=0))
    }
}
fun JournalDao.finishSession(id:Long,now:Long=System.currentTimeMillis()) {
    val w=active()?.takeIf {it.id==id} ?: return
    latestRest(id)?.let {updateRest(it.settled(now,"结束训练"))}
    update(w.copy(ended=now,deadline=0));forget("draft/$id/")
}
fun JournalDao.undoSet(expected:SetRest,now:Long=System.currentTimeMillis()) {
    val w=active() ?: return
    val last=latestRest(w.id) ?: return
    if(last.recordedAt!=expected.recordedAt || last.exercise!=expected.exercise || last.number!=expected.number)return
    val row=entries(w.id).lastOrNull() ?: return
    if(row.exercise!=last.exercise || row.number!=last.number)return
    removeEntry(row);removeRest(last);deletePref(plateKey(last))
    val prev=latestRest(w.id)
    var deadline=0L
    if(prev!=null){
        var restored=prev.copy(interval=null)
        if(prev.outcome=="提前记组"){
            restored=restored.copy(actual=null,outcome=null)
            if(now>=restored.deadline)restored=restored.settled(now,"到点") else deadline=restored.deadline
        }
        updateRest(restored)
    }
    update(w.copy(deadline=deadline))
}
fun Screen.restOf(e:Entry)=rests.find {it.workout==e.workout && it.exercise==e.exercise && it.number==e.number}
fun restText(r:SetRest?)=if(r==null)"休息未记录" else
    "计划 ${r.planned} 秒 · 加时 ${r.added} 秒 · 实际 ${r.actual ?: 0} 秒 · ${r.outcome ?: "计时中"}"+
    (r.interval?.let {" · 至下次记组 $it 秒"} ?: "")

fun plateKey(r:SetRest)="plateSet/${r.workout}/${r.number}/${r.exercise}"

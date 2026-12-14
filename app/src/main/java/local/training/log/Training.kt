package local.training.log

import org.json.JSONArray
import java.math.BigDecimal
import java.text.SimpleDateFormat
import java.util.*

val rotation = listOf("推","拉","腿","休")
val builtinMuscles = linkedMapOf("卧推" to "胸","深蹲" to "腿","硬拉" to "臀","划船" to "背","肩推" to "肩","引体向上" to "背","弯举" to "手臂","提踵" to "小腿")
val muscles = listOf("胸","背","腿","臀","肩","二头","三头","手臂","小腿","核心","其他")
private val defaults = mapOf("推" to listOf("卧推","肩推"), "拉" to listOf("划船","引体向上","弯举"), "腿" to listOf("深蹲","硬拉","提踵"))
private const val DAY = 86400000L
private fun dayFormat() = SimpleDateFormat("yyyy-MM-dd",Locale.US)
private fun utcFormat() = dayFormat().apply { timeZone=TimeZone.getTimeZone("UTC") }
fun dayAt(time:Long):Long = utcFormat().parse(dayFormat().format(Date(time)))!!.time / DAY
fun today() = dayAt(System.currentTimeMillis())
fun dayName(day:Long):String = utcFormat().format(Date(day*DAY))
fun monday(day:Long) = day - Math.floorMod(day+3,7L)
fun names(raw:String):List<String> = JSONArray(raw).let { a -> (0 until a.length()).map { a.getString(it) } }
fun packed(list:List<String>) = JSONArray(list.distinct()).toString()
data class PlanItem(val key:String,val sets:Int=3,val reps:Int=8)
fun planItems(raw:String):List<PlanItem> {
    val array=JSONArray(raw)
    return (0 until array.length()).map { index ->
        val row=array.optJSONObject(index)
        if(row==null) PlanItem(array.getString(index))
        else PlanItem(row.getString("key"),row.getInt("sets"),row.getInt("reps"))
    }
}
fun encodePlan(items:List<PlanItem>) = JSONArray().apply {
    items.forEach { item -> put(org.json.JSONObject().put("key",item.key).put("sets",item.sets).put("reps",item.reps)) }
}.toString()
fun Screen.template(kind:String) = prefs["template/$kind"]?.let(::planItems) ?: defaults[kind].orEmpty().map {PlanItem(it)}
fun Screen.kind(day:Long):String {
    val anchor=prefs["anchor"]?.toLongOrNull() ?: today()
    val offset=rotation.indexOf(prefs["first"] ?: "推").coerceAtLeast(0)
    return prefs["day/$day"] ?: rotation[Math.floorMod(day-anchor+offset,4L).toInt()]
}
fun duration(ms:Long):String {
    val seconds=ms.coerceAtLeast(0)/1000
    return String.format(Locale.ROOT,"%02d:%02d:%02d",seconds/3600,seconds/60%60,seconds%60)
}
data class Summary(val workouts:List<Workout>, val rows:List<Entry>) {
    val ms get()=workouts.sumOf { (it.ended!!-it.started).coerceAtLeast(0) }
    val reps get()=rows.sumOf { it.reps.toLong() }
    val volume get()=rows.fold(BigDecimal.ZERO) { sum,e -> sum+e.kg.toBigDecimal()*e.reps.toBigDecimal() }.stripTrailingZeros().toPlainString()
}
fun Screen.summary(first:Long,last:Long):Summary {
    val ws=history.filter { dayAt(it.started) in first..last }
    val ids=ws.mapTo(HashSet()) { it.id }
    return Summary(ws,all.filter { it.workout in ids })
}
fun JournalDao.setPlan(w:Workout, list:List<PlanItem>, kind:String=w.kind) {
    stashDraft(w)
    put(Setting(dayPlanKey(dayAt(w.started),kind),encodePlan(list)))
    val changed=w.copy(kind=kind,plan=encodePlan(list))
    if (w.exercise != null && list.none {it.key==w.exercise}) update(changed.copy(exercise=null,kg="0",reps=8))
    else update(changed)
}

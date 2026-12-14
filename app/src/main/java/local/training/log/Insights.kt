package local.training.log

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.math.BigDecimal
import java.math.MathContext
import kotlin.math.roundToInt

@Composable fun BodyMeasures(s:Screen,busy:Boolean,write:Write) {
    var day by rememberSaveable { mutableLongStateOf(today()) }
    val fields=remember(day,s.measures,s.prefs["dimensions"]) {
        mutableStateMapOf<String,String>().apply {
            val known=listOf("体重","腰围","胸围","臀围","上臂围","大腿围")+names(s.prefs["dimensions"] ?: "[]")+s.measures.map {it.name}
            known.distinct().forEach {n->put(n,s.measures.firstOrNull {it.day==day && it.name==n}?.value.orEmpty())}
        }
    }
    var custom by rememberSaveable { mutableStateOf("") }
    var notice by remember(day) {mutableStateOf("")}
    val valid=fields.values.all {it.isBlank() || (kilograms(it)?.toBigDecimal()?.signum() ?: 0)>0}
    Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(12.dp)) {
        DateControl(day){day=it}
        val dates=s.measures.map {it.day}.distinct()
        if(dates.isNotEmpty()) Choice("选择测量记录",dates.map(::dayName)) {label->day=dates.first {dayName(it)==label}}
        fields.keys.sortedWith(compareBy<String>{it!="体重"}.thenBy{it}).forEach {n->
            OutlinedTextField(fields[n].orEmpty(),{fields[n]=it;notice=""},label={Text(n+if(n=="体重") " (kg)" else " (cm)")},
                singleLine=true,keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Decimal),modifier=Modifier.fillMaxWidth())
        }
        OutlinedTextField(custom,{custom=it},singleLine=true,label={Text("自定义围度名称")})
        TextButton(enabled=custom.isNotBlank() && custom.trim() !in fields,onClick={fields[custom.trim()]="";custom=""}){Text("添加围度")}
        Button(enabled=!busy && valid,onClick={
            val rows=fields.mapNotNull {(n,v)->kilograms(v)?.let {Measure(day,n,it)}}
            val dimensions=fields.keys.filter {it!="体重"}
            write {clearMeasures(day);addMeasures(rows);put(Setting("dimensions",packed(dimensions)))}
            notice="已提交保存"
        }) {Text("保存当日数据")}
        if(notice.isNotEmpty())Text(notice)
        Section("测量历史")
        s.measures.groupBy {it.day}.forEach { (d,rows)->
            TextButton(onClick={day=d}) {Text(dayName(d)+"　"+rows.joinToString(" · "){it.name+" "+it.value+if(it.name=="体重") " kg" else " cm"})}
        }
    }
}

@Composable fun Reports(s:Screen) {
    var day by rememberSaveable { mutableLongStateOf(today()) }
    var weekly by rememberSaveable {mutableStateOf(false)}
    val first=if(weekly) monday(day) else day
    val last=if(weekly) first+6 else day
    val report=s.summary(first,last)
    Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(12.dp)) {
        DateControl(day){day=it}
        val dates=s.history.map {dayAt(it.started)}.distinct()
        if(dates.isNotEmpty()) Choice("选择打卡日期",dates.map(::dayName)) {label->day=dates.first {dayName(it)==label}}
        Choice(if(weekly) "周报" else "日报",listOf("日报","周报")){weekly=it=="周报"}
        if(weekly)Text(dayName(first)+" 至 "+dayName(last)) else Text("当日安排 · "+s.kind(day))
        Section(if(report.workouts.isEmpty()) "无训练打卡" else "已打卡 · ${report.workouts.size} 次训练")
        Text("训练时长　"+duration(report.ms))
        Text("训练组数　${report.rows.size} 组")
        Text("总次数　${report.reps} 次")
        Text("训练量　${report.volume} kg")
        Section("主要肌群 · 按组数")
        report.rows.groupingBy {it.muscle}.eachCount().toList().sortedByDescending {it.second}.forEach {(m,count)->
            Text("$m　$count 组"); LinearProgressIndicator(progress={count.toFloat()/report.rows.size},modifier=Modifier.fillMaxWidth())
        }
        Section("训练记录")
        report.workouts.forEach {w->
            Text(dayName(dayAt(w.started))+" · "+w.kind+" · "+duration(w.ended!!-w.started))
            report.rows.filter {it.workout==w.id}.forEach {e->Text("${s.label(e.exercise)} · 第 ${e.number} 组　${e.kg} kg × ${e.reps}")}
        }
    }
}

@Composable fun Trends(s:Screen) {
    var name by rememberSaveable {mutableStateOf("卧推")}
    val byWorkout=s.history.associate {it.id to dayAt(it.started)}
    val days=s.all.filter {it.exercise==name && it.workout in byWorkout}.groupBy {byWorkout.getValue(it.workout)}.toSortedMap()
    var day by remember(name,days.keys.toList()) {mutableLongStateOf(days.keys.lastOrNull() ?: today())}
    Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(12.dp)) {
        var picking by remember { mutableStateOf(false) }
        OutlinedButton(onClick={picking=true}) { Text(s.label(name)) }
        if(picking) ExercisePicker(s,s.exercises,false,{picking=false}) {name=it.single();picking=false}
        if(days.isEmpty()) Text("该动作尚无已结束的训练") else {
            val dates=days.keys.toList()
            val values=days.values.toList()
            val series=listOf("最高重量 (kg)" to values.map {it.maxOf {e->e.kg.toBigDecimal()}},
                "组数" to values.map {it.size.toBigDecimal()},
                "总次数" to values.map {it.sumOf {e->e.reps.toLong()}.toBigDecimal()})
            series.forEach { (title,points)->
                Section("$title　"+points[dates.indexOf(day)].toPlainString())
                val peak=points.maxOrNull()!!.max(BigDecimal.ONE)
                Canvas(Modifier.fillMaxWidth().height(88.dp).pointerInput(dates) {
                    detectTapGestures {p->
                        val target=dates.first()+((p.x-8f)/(size.width-16f)).coerceIn(0f,1f)*(dates.last()-dates.first())
                        day=dates.minBy {kotlin.math.abs(it-target)}
                    }
                }) {
                    fun x(i:Int)=if(dates.size==1) size.width/2 else 8f+(size.width-16f)*(dates[i]-dates.first()).toFloat()/(dates.last()-dates.first())
                    val coords=points.mapIndexed {i,v->Offset(x(i),size.height-6f-(size.height-12f)*v.divide(peak,MathContext.DECIMAL32).toFloat())}
                    drawLine(Color.LightGray,Offset(8f,size.height-4f),Offset(size.width-8f,size.height-4f))
                    coords.zipWithNext().forEach {(a,b)->drawLine(Color(0xFF317B61),a,b,3f)}
                    coords.forEachIndexed {i,p->drawCircle(if(dates[i]==day) Color(0xFFBB5F26) else Color(0xFF317B61),if(dates[i]==day) 7f else 4f,p)}
                }
            }
            Text(dayName(dates.first())+" 至 "+dayName(dates.last()))
            Choice("查看日期 · "+dayName(day),dates.map(::dayName)) {label->day=dates.first {dayName(it)==label}}
            Section("逐组明细")
            days.getValue(day).groupBy {it.workout}.forEach { (id,rows)->
                Text("训练 #$id");rows.forEach {Text("第 ${it.number} 组　${it.kg} kg × ${it.reps}")}
            }
        }
    }
}

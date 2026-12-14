package local.training.log

import android.os.Bundle
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val pine = Color(0xFF155A45)
private val paper = Color(0xFFF7F8F3)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(21, 67, 51)
        val store = Store(Journal.open(this),loadCatalog(this))
        setContent {
            val night=isSystemInDarkTheme()
            val colors=if(night)darkColorScheme(primary=Color(0xffd5f57c),onPrimary=Color(0xff19210e),
                background=Color(0xff101519),surface=Color(0xff1c2429),onSurface=Color(0xfff1f4ee),
                primaryContainer=Color(0xff344338),onPrimaryContainer=Color(0xffe0f5b4),
                surfaceContainerLow=Color(0xff202a2e),secondary=Color(0xffbbd6bf))
            else lightColorScheme(primary=pine,background=paper,surface=Color.White,onSurface=Color(0xff162822),
                surfaceContainerLow=Color(0xffeef2ec),primaryContainer=Color(0xffd9ebda),onPrimaryContainer=Color(0xff173c2b),secondary=pine)
            SideEffect {
                window.statusBarColor=if(night)android.graphics.Color.rgb(16,21,25) else android.graphics.Color.rgb(21,67,51)
                window.navigationBarColor=if(night)android.graphics.Color.rgb(16,21,25) else android.graphics.Color.BLACK
            }
            MaterialTheme(colorScheme=colors){
                Surface(modifier=Modifier.fillMaxSize(),color=colors.background){JournalApp(store)}
            }
        }
    }
}

private fun date(time: Long) = SimpleDateFormat("yyyy年M月d日 HH:mm", Locale.CHINA).format(Date(time))

@Composable private fun JournalApp(store: Store) {
    var state by remember { mutableStateOf<Screen?>(null) }
    var busy by remember { mutableStateOf(false) }
    var orderUndo by remember {mutableStateOf<(() -> Unit)?>(null)}
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    var page by rememberSaveable { mutableStateOf("home") }
    var detailId by rememberSaveable { mutableLongStateOf(0L) }
    var dialog by rememberSaveable { mutableStateOf("") }
    var customInitial by rememberSaveable { mutableStateOf("") }
    var editing by remember { mutableStateOf<Entry?>(null) }
    var lastTap by remember { mutableLongStateOf(-1000L) }
    LaunchedEffect(store) { state = withContext(Dispatchers.IO) { store.seed() } }
    val s = state ?: run { Box(contentAlignment = Alignment.Center) { CircularProgressIndicator() }; return }
    val w = s.active
    val focus=LocalFocusManager.current
    val ctx=LocalContext.current
    val buffers=remember {ctx.getSharedPreferences("draftInputs",0)}
    val prefix="${w?.id}/${w?.exercise}/"
    var rawKg by remember(prefix){mutableStateOf(buffers.getString(prefix+"kg",null))}
    var rawReps by remember(prefix){mutableStateOf(buffers.getString(prefix+"reps",null))}
    var inputOpen by rememberSaveable(prefix){mutableStateOf(false)}
    fun weightInput(value:String?){rawKg=value;buffers.edit().putString(prefix+"kg",value).apply()}
    fun repsInput(value:String?){rawReps=value;buffers.edit().putString(prefix+"reps",value).apply()}
    val pinned=w?.exercise?.let {s.prefs["pin/$it"]=="1"}==true
    val level=plateLevel(s.prefs["level/${w?.exercise}"])
    val pounds=s.prefs["lb/${w?.exercise}"]=="1"
    val pendingKg=if(pinned)plateKg(level) else kilograms(rawKg ?: w?.kg.orEmpty())
    val pendingReps=(rawReps ?: w?.reps?.toString()).orEmpty().takeIf {it.matches(Regex("[0-9]+"))}?.toIntOrNull()?.takeIf {it>0}
    val valid=w?.exercise!=null && pendingKg!=null && pendingReps!=null
    fun change(action: JournalDao.() -> Unit) {
        if (busy) return
        orderUndo=null
        busy = true
        scope.launch {
            try { state = withContext(Dispatchers.IO) { store.change(action) } }
            catch (e: Exception) { if (e is CancellationException) throw e; error = "未能保存，请重试。" }
            finally { busy = false }
        }
    }
    LaunchedEffect(w?.deadline,busy) {
        if(w!=null && w.deadline>0 && !busy) {
            while(true){
                val remaining=w.deadline-System.currentTimeMillis()
                if(remaining<=0)break
                delay(minOf(remaining,500))
            }
            change {expireRest(System.currentTimeMillis())}
        }
    }
    BackHandler(enabled = page != "home" && dialog.isEmpty()) {
        page = if (page == "detail") "history" else "home"
    }
    Column(Modifier.fillMaxSize().navigationBarsPadding().imePadding().padding(horizontal = 16.dp)) {
        when {
            page in listOf("身体数据","训练曲线","日报与周报","训练照片") -> {
                Header(page, "返回") { page = "home" }
                when (page) {
                    "身体数据" -> BodyMeasures(s,busy,::change)
                    "训练曲线" -> Trends(s)
                    "日报与周报" -> Reports(s)
                    else -> Photos()
                }
            }
            page == "detail" -> {
                val workout = s.history.firstOrNull { it.id == detailId }
                val rows by produceState(emptyList<Entry>(), detailId) {
                    value = withContext(Dispatchers.IO) { store.dao.entries(detailId) }
                }
                Header("训练详情", "返回") { page = "history" }
                workout?.let { Text(date(it.started)+" · "+it.kind+" · "+duration(it.ended!!-it.started)) }
                LazyColumn(verticalArrangement=Arrangement.spacedBy(6.dp)) { items(rows) { Text("${s.label(it.exercise)} · 第 ${it.number} 组　${it.kg} kg × ${it.reps}\n${restText(s.restOf(it))}", Modifier.padding(vertical = 10.dp)) } }
            }
            page == "history" -> {
                Header("训练历史", "返回") { page = "home" }
                if (s.history.isEmpty()) Text("结束训练后，可以在这里查看每一组。")
                LazyColumn { items(s.history) { item ->
                    OutlinedButton(onClick = { detailId = item.id; page = "detail" }, modifier = Modifier.fillMaxWidth()) {
                        Text(date(item.started) + "  ·  查看记录")
                    }
                } }
            }
            w == null -> {
                Header("健身记录", "训练历史") { page = "history" }
                val viewport=rememberViewport()
                Column(Modifier.weight(1f).onGloballyPositioned {viewport.frame=it}.verticalScroll(viewport.scroll),verticalArrangement=Arrangement.spacedBy(8.dp)) {
                    val kind=s.kind(today())
                    val plan=s.dailyPlan(today(),kind)
                    Surface(color=MaterialTheme.colorScheme.primaryContainer,shape=MaterialTheme.shapes.large){
                        Column(Modifier.fillMaxWidth().padding(16.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                            Text("今日计划  ·  "+dayName(today()),style=MaterialTheme.typography.labelLarge)
                            Text("今日 · "+kind,style=MaterialTheme.typography.headlineLarge,fontWeight=FontWeight.Bold)
                            Text("${plan.size} 个动作　·　${plan.sumOf{it.sets}} 组　·　"+if(s.summary(today(),today()).workouts.isEmpty())"尚未打卡" else "已打卡")
                        }
                    }
                    if(s.prefs["layout/hint"]==null)TextButton(onClick={change{put(Setting("layout/hint","1"))}}){
                        Text("轻点进入，长按拖动排序；长按后松手可操作。知道了")
                    }
                    Plans(s,false,busy,::change,viewport,{orderUndo=it}){key -> change {begin(s,key)}}
                    val modules=mapOf("body" to "身体数据","trends" to "训练曲线","report" to "日报与周报","photos" to "训练照片")
                    val order=((s.prefs["layout/modules"]?.let(::names) ?: emptyList())+modules.keys).distinct().filter{it in modules}
                    var selected by rememberSaveable{mutableStateOf<String?>(null)}
                    fun move(ids:List<String>){val old=order;change{put(Setting("layout/modules",packed(ids)))};orderUndo={change{put(Setting("layout/modules",packed(old)))}}}
                    TouchList(order,viewport,{modules.getValue(it)},{""},null,{page=modules.getValue(it)},{selected=it},::move)
                    selected?.let{id->Actions(modules.getValue(id),{selected=null}){
                        Action("打开"){page=modules.getValue(id);selected=null}
                    }}
                }
                orderUndo?.let{action->TextButton(enabled=!busy,onClick={action();orderUndo=null}){Text("撤销排序")}}
                Button(onClick = { change {begin(s)} },
                    enabled = !busy, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("开始训练") }
                Spacer(Modifier.height(6.dp))
            }
            else -> {
                Header("本次训练", "结束训练") { dialog = "end" }
                Surface(color=MaterialTheme.colorScheme.surfaceContainerLow,shape=MaterialTheme.shapes.medium){
                    Column(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=6.dp)){
                        Row(verticalAlignment=Alignment.CenterVertically){
                            Elapsed(w.started,Modifier.weight(1f));Text(w.kind+"日",style=MaterialTheme.typography.labelLarge)
                        }
                        w.exercise?.let{k->
                            val plan=planItems(w.plan).find{it.key==k}
                            Text(s.label(k),style=MaterialTheme.typography.headlineSmall,fontWeight=FontWeight.Bold)
                            if(plan!=null){
                                LinearProgressIndicator(progress={(s.current.size.toFloat()/plan.sets).coerceIn(0f,1f)},modifier=Modifier.fillMaxWidth())
                                Text("已完成 ${s.current.size} / ${plan.sets} 组 · 目标 ${plan.reps} 次",style=MaterialTheme.typography.labelMedium)
                            }
                        }
                    }
                }
                    val latest=s.rests.lastOrNull {it.workout==w.id && it.outcome==null}
                    if(latest!=null && w.deadline>0) RestPanel(latest,s.label(latest.exercise),busy,
                        {change {adjustRest(latest,false)}},{change {adjustRest(latest,true)}})
                val viewport=rememberViewport()
                Column(Modifier.weight(1f).onGloballyPositioned{viewport.frame=it}.verticalScroll(viewport.scroll),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Plans(s,true,busy,::change,viewport,{orderUndo=it}){key -> change {selectExercise(w,key)}}
                    OutlinedButton(onClick = { dialog = "pick" }, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                        Text(w.exercise?.let { "切换动作 · ${s.label(it)}" } ?: "选择动作")
                    }
                    if (w.exercise != null) {
                        val n = s.current.size + 1
                        Text("${s.label(w.exercise)}  /  第 ${n} 组", fontWeight = FontWeight.Bold, fontSize = 24.sp)
                        planItems(w.plan).find {it.key==w.exercise}?.let {Text("目标 ${it.sets} 组 × ${it.reps} 次")}
                        val ex=s.exercises.firstOrNull {it.name==w.exercise}
                        Text(ex?.let {s.meta(it)?.load} ?: "按填入公斤数记录。",style=MaterialTheme.typography.bodySmall)
                        val prev = s.previous.getOrNull(n-1) ?: s.previous.lastOrNull()
                        Text(if (prev == null) "暂无上次成绩" else {
                            val label = if (n > s.previous.size) "上次末组" else "上次成绩"
                            "$label · 第 ${prev.number} 组　${prev.kg} kg × ${prev.reps}"
                        }, color = MaterialTheme.colorScheme.primary)
                        prev?.let { Text("上次休息 · "+restText(s.restOf(it))) }
                        val key=w.exercise
                        val pin=pinned
                        val lb=pounds
                        Row {
                            Choice(if(pin)"插销模式" else "普通模式",listOf("普通模式","插销模式"),!busy){mode ->
                                change {put(Setting("pin/$key",if(mode=="插销模式")"1" else "0"))}
                            }
                            TextButton(onClick={dialog="restDefault"}){Text("默认休息 ${s.prefs["rest/$key"] ?: "90"} 秒")}
                        }
                        if(pin) {
                            Counter("档位", "第 $level 档", !busy,{dialog="levels"}) { step ->
                                change {put(Setting("level/$key",(level+step).coerceIn(1,19).toString()))}
                            }
                            TextButton(onClick={change {put(Setting("lb/$key",if(lb)"0" else "1"))}}){
                                Text(plateLabel(level,lb)+" · 切换主单位")
                            }
                        } else Counter("重量", (rawKg ?: w.kg)+" kg", !busy, { inputOpen=true }, { direction ->
                            val value = ((pendingKg ?: "0").toBigDecimal() + "2.5".toBigDecimal() * direction.toBigDecimal())
                                .max(java.math.BigDecimal.ZERO).stripTrailingZeros().toPlainString()
                            weightInput(value); change { update(w.copy(kg = value)) }
                        })
                        Counter("次数", (rawReps ?: w.reps.toString())+" 次", !busy, { inputOpen=true }, { direction ->
                            val value=((pendingReps ?: 1).toLong()+direction).coerceIn(1L,Int.MAX_VALUE.toLong()).toInt()
                            repsInput(value.toString());change { update(w.copy(reps=value)) }
                        })
                        if(inputOpen){
                            if(!pin) OutlinedTextField(rawKg ?: w.kg,::weightInput,label={Text("待存公斤")},singleLine=true,
                                isError=pendingKg==null,keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Decimal))
                            OutlinedTextField(rawReps ?: w.reps.toString(),::repsInput,label={Text("待存次数")},singleLine=true,
                                isError=pendingReps==null,keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Number))
                            TextButton(enabled=valid && !busy,onClick={
                                focus.clearFocus();inputOpen=false
                                change {update(w.copy(kg=if(pin)w.kg else pendingKg!!,reps=pendingReps!!))}
                            }){Text("完成输入")}
                        }
                    }
                    s.entries.lastOrNull()?.let {last -> s.restOf(last)?.let {r ->
                        TextButton(enabled=!busy,onClick={change {undoSet(r)}}){Text("撤销最后一组 · ${s.label(last.exercise)}")}
                    } }
                    if (s.current.isNotEmpty()) {
                        Text("已记组", fontWeight = FontWeight.Bold)
                        s.current.asReversed().forEach { entry ->
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text("第 ${entry.number} 组　${entry.kg} kg × ${entry.reps}", Modifier.weight(1f))
                                TextButton(onClick = { editing = entry; dialog = "correct" }, enabled = !busy) { Text("修改") }
                            }
                        }
                    }
                }
                orderUndo?.let{action->TextButton(enabled=!busy,onClick={action();orderUndo=null}){Text("撤销排序")}}
                Button(onClick = {
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastTap >= 700 && valid) {
                        lastTap = now
                        focus.clearFocus();inputOpen=false
                        change {
                            recordValues(w,s.current.size,pendingKg!!,pendingReps!!)
                        }
                    }
                }, enabled = valid && !busy,
                    modifier = Modifier.fillMaxWidth().padding(vertical=6.dp).heightIn(min=60.dp)) {
                    Column(horizontalAlignment=Alignment.CenterHorizontally){
                        Text(w.exercise?.let {s.label(it)+" · 记第 ${s.current.size+1} 组"} ?: "选择动作")
                        if(valid) Text((if(pinned)"第 $level 档 · "+plateLabel(level,pounds) else "$pendingKg kg")+" × $pendingReps 次",
                            fontWeight=FontWeight.Bold,fontSize=17.sp)
                        else if(w.exercise!=null) Text("请填写有效重量和正整数次数")
                    }
                }
            }
        }
    }
    when (dialog) {
        "levels" -> if(w?.exercise!=null) LevelsDialog(s.prefs["lb/${w.exercise}"]=="1",{dialog=""}){level ->
            change {put(Setting("level/${w.exercise}",level.toString()))};dialog=""
        }
        "reps","restDefault" -> if(w?.exercise!=null){
            val rest=dialog=="restDefault"
            NumberDialog(if(rest)"默认休息（秒）" else "次数",if(rest)s.prefs["rest/${w.exercise}"] ?: "90" else w.reps.toString(),
                if(rest)86400 else Int.MAX_VALUE,{dialog=""}){v ->
                change {if(rest)put(Setting("rest/${w.exercise}",v.toString())) else update(w.copy(reps=v))};dialog=""
            }
        }
        "end" -> AlertDialog(onDismissRequest = { dialog = "" }, title = { Text("结束本次训练？") },
            text = { Text("共记录 ${s.entries.size} 组，结束后可在历史中查看。") },
            confirmButton = { TextButton(onClick = { w?.let { change { finishSession(it.id)
                        val cleanup=buffers.edit()
                        buffers.all.keys.filter {k->k.startsWith("${it.id}/")}.forEach(cleanup::remove)
                        cleanup.apply() } }; dialog = "" }) { Text("确认结束") } },
            dismissButton = { TextButton(onClick = { dialog = "" }) { Text("继续训练") } })
        "pick" -> ExercisePicker(s, s.exercises.sortedBy { ex ->
            planItems(w?.plan ?: "[]").indexOfFirst {it.key==ex.name}.let { if(it<0) Int.MAX_VALUE else it }
        },false,{dialog=""},{customInitial=it;dialog="custom"}) { keys ->
            w?.let {change {selectExercise(it,keys.single())}};dialog=""
        }
        "custom" -> {
            var name by rememberSaveable { mutableStateOf(customInitial) }
            AlertDialog(onDismissRequest = { dialog = "" }, title = { Text("自定义动作") },
                text = { OutlinedTextField(name, { name = it }, singleLine = true, label = { Text("动作名称") }) },
                confirmButton = { TextButton(enabled = name.isNotBlank(), onClick = {
                    w?.let { change { val k=customKey(name.trim());setPlan(it,planItems(it.plan)+PlanItem(k));selectExercise(active()!!,k) } }; dialog = ""
                }) { Text("保存并选择") } }, dismissButton = { TextButton(onClick = { dialog = "" }) { Text("取消") } })
        }
        "correct" -> if(w!=null) editing?.let {entry ->
            val timer=s.restOf(entry)
            val marked=timer?.let {s.prefs[plateKey(it)]?.toIntOrNull()}
            fun save(kg:String,reps:Int,correctLevel:Int?){
                val last=entry==s.current.lastOrNull()
                if(last){
                    if(marked==null)weightInput(kg)
                    repsInput(reps.toString())
                }
                change {
                    correct(entry.copy(kg=kg,reps=reps))
                    if(correctLevel!=null && timer!=null)put(Setting(plateKey(timer),correctLevel.toString()))
                    if(last){
                        if(correctLevel!=null)put(Setting("level/${entry.exercise}",correctLevel.toString()))
                        update(w.copy(kg=if(marked==null)kg else w.kg,reps=reps))
                    }
                }
                dialog=""
            }
            if(marked!=null) PlateCorrection(marked,entry.reps,pounds,{dialog=""}){l,n->save(plateKg(l),n,l)}
            else ValuesDialog(entry.kg,entry.reps,"修改第 ${entry.number} 组",{dialog=""}){kg,n->save(kg,n,null)}
        }

    }
    error?.let { AlertDialog(onDismissRequest = { error = null }, text = { Text(it) },
        confirmButton = { TextButton(onClick = { error = null }) { Text("知道了") } }) }
}

@Composable private fun Header(title: String, action: String, click: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        TextButton(onClick = click) { Text(action) }
    }
}

@Composable private fun Counter(label: String, value: String, enabled: Boolean, edit: () -> Unit, step: (Int) -> Unit) {
    Surface(shape = RoundedCornerShape(14.dp), color = MaterialTheme.colorScheme.surface) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label)
            TextButton(onClick = { step(-1) }, enabled = enabled, modifier = Modifier.width(48.dp).semantics { contentDescription = "减少$label" }) { Text("−") }
            TextButton(onClick = edit, enabled = enabled, modifier = Modifier.weight(1f)) { Text(value, fontSize = 20.sp, fontWeight = FontWeight.Bold) }
            TextButton(onClick = { step(1) }, enabled = enabled, modifier = Modifier.width(48.dp).semantics { contentDescription = "增加$label" }) { Text("+") }
        }
    }
}

@Composable private fun ValuesDialog(initialKg: String, initialReps: Int, title: String,
    close: () -> Unit, save: (String, Int) -> Unit) {
    var kg by rememberSaveable { mutableStateOf(initialKg) }
    var reps by rememberSaveable { mutableStateOf(initialReps.toString()) }
    val parsedKg = kilograms(kg)
    val parsedReps = reps.takeIf { it.matches(Regex("[0-9]+")) }?.toIntOrNull()?.takeIf { it > 0 }
    AlertDialog(onDismissRequest = close, title = { Text(title) }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(kg, { kg = it }, label = { Text("公斤") }, singleLine = true,
                isError = kg.isNotEmpty() && parsedKg == null, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
            OutlinedTextField(reps, { reps = it }, label = { Text("次数") }, singleLine = true,
                isError = reps.isNotEmpty() && parsedReps == null, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
        }
    }, confirmButton = { TextButton(enabled = parsedKg != null && parsedReps != null,
        onClick = { if (parsedKg != null && parsedReps != null) save(parsedKg, parsedReps) }) { Text("保存") } },
        dismissButton = { TextButton(onClick = close) { Text("取消") } })
}

package local.training.log

import android.app.DatePickerDialog
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import java.util.Calendar

typealias Write = (JournalDao.()->Unit)->Unit

@Composable fun Elapsed(start:Long, modifier:Modifier) {
    var now by remember(start) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(start) { while(true) { now=System.currentTimeMillis(); delay(1000) } }
    Text("已训练 "+duration(now-start),modifier)
}

@Composable fun DateControl(day:Long,onDate:(Long)->Unit) {
    val ctx=LocalContext.current
    Row(verticalAlignment=Alignment.CenterVertically) {
        TextButton(onClick={onDate(day-1)}) {Text("前日")}
        OutlinedButton(onClick={
            val parts=dayName(day).split("-").map(String::toInt)
            DatePickerDialog(ctx,{_,y,m,d -> onDate(dayAt(Calendar.getInstance().apply { set(y,m,d,12,0,0) }.timeInMillis)) },
                parts[0],parts[1]-1,parts[2]).show()
        }, modifier=Modifier.weight(1f)) {Text(dayName(day))}
        TextButton(onClick={onDate(day+1)}) {Text("后日")}
    }
}

@Composable fun Choice(text:String, options:List<String>, enabled:Boolean=true, onPick:(String)->Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton(onClick={open=true},enabled=enabled) {Text(text)}
        DropdownMenu(expanded=open,onDismissRequest={open=false},modifier=Modifier.heightIn(max=320.dp)) {
            options.forEach { item -> DropdownMenuItem(text={Text(item)},onClick={open=false;onPick(item)}) }
        }
    }
}

@Composable fun Section(text:String) = Text(text,fontWeight=FontWeight.Bold,style=MaterialTheme.typography.titleMedium)

@Composable fun Plans(s:Screen,session:Boolean,busy:Boolean,write:Write,viewport:TouchViewport,offerUndo:((()->Unit)?)->Unit,choose:(String)->Unit) {
    val w=s.active
    var day by rememberSaveable {mutableLongStateOf(today())}
    var type by rememberSaveable {mutableStateOf("推")}
    var picker by rememberSaveable {mutableStateOf("")}
    var editing by remember {mutableStateOf<PlanItem?>(null)}
    var sheet by rememberSaveable {mutableStateOf<String?>(null)}
    var remove by rememberSaveable {mutableStateOf<String?>(null)}
    var rename by rememberSaveable {mutableStateOf<String?>(null)}
    var newName by rememberSaveable {mutableStateOf<String?>(null)}
    var manage by rememberSaveable {mutableStateOf(false)}
    var group by rememberSaveable {mutableStateOf<String?>(null)}
    var saveTarget by rememberSaveable {mutableStateOf(false)}
    val expandedKey=if(session)"layout/sessionExpanded" else "layout/homeExpanded"
    val expanded=s.prefs[expandedKey]?.toBoolean() ?: !session
    val kind=w?.kind ?: s.kind(today())
    var templateDraft by rememberSaveable(type){mutableStateOf<String?>(null)}
    val items=when{
        manage->templateDraft?.let(::planItems) ?: s.template(type)
        session && w!=null->planItems(w.plan)
        else->s.dailyPlan(today(),kind)
    }
    fun save(list:List<PlanItem>){
        if(busy)return
        if(manage){templateDraft=encodePlan(list);write{put(Setting("template/"+type,encodePlan(list)))};return}
        write {
            if(session && w!=null)active()?.takeIf{it.id==w.id}?.let {setPlan(it,list)}
            else put(Setting(dayPlanKey(today(),kind),encodePlan(list)))
        }
    }
    fun reorder(keys:List<String>){val before=items;save(keys.map {k->items.first {it.key==k}});offerUndo {save(before)}}
    Column(verticalArrangement=Arrangement.spacedBy(6.dp)){
        Row(verticalAlignment=Alignment.CenterVertically){
            TextButton(enabled=!busy,onClick={write{put(Setting(expandedKey,(!expanded).toString()))}}){Text((if(expanded)"收起" else "展开")+"动作清单 · "+items.size)}
            if(!session)TextButton(onClick={manage=!manage;templateDraft=null;if(!expanded)write{put(Setting(expandedKey,"true"))}}){Text(if(manage)"返回今日清单" else "计划轮换")}
        }
        if(!expanded)return@Column
        if(manage){
            DateControl(day){day=it}
            Choice("从所选日期开始轮换",rotation,!busy){k->write{put(Setting("anchor",day.toString()));put(Setting("first",k));put(Setting("day/$day",k))}}
            Choice("当日类型 · "+s.kind(day),rotation,!busy){k->write{put(Setting("day/$day",k))}}
            Choice("常用计划 · "+type,rotation.take(3),!busy){type=it;templateDraft=null}
        }else if(session && w!=null){
            Choice("本次类型 · "+w.kind,rotation,!busy){k->write{active()?.let{setPlan(it,s.dailyPlan(dayAt(it.started),k),k);put(Setting("day/"+dayAt(it.started),k))}}}
        }
        Section(if(manage)"$type 日常用计划" else if(session)"本次动作" else "今日动作")
        if(items.isEmpty())Text("尚未安排动作")
        TouchList(items.map {it.key},viewport,{k->s.label(k)},{k->
            val count=if(session)s.entries.count {it.exercise==k} else s.summary(today(),today()).rows.count {it.exercise==k}
            "$count/"+items.first{it.key==k}.sets+" 组"
        },if(session)w?.exercise else null,{k->if(!busy){if(manage)sheet=k else choose(k)}},{sheet=it}){if(!busy)reorder(it)}
        Row{
            TextButton(onClick={picker="add"}){Text("添加动作")}
            TextButton(onClick={newName=""}){Text("新建动作")}
        }
        TextButton(onClick={saveTarget=true}){Text("保存到常用计划")}
    }
    if(saveTarget) Actions("保存到常用计划",{saveTarget=false}){
        rotation.take(3).forEach {k->Action("保存为"+k+"日模板"){write{put(Setting("template/"+k,encodePlan(items)))};saveTarget=false}}
    }
    sheet?.let {key->val i=items.indexOfFirst{it.key==key}
        if(i>=0)Actions(s.label(key),{sheet=null},(if(manage)"常用计划" else if(session)"仅本次训练" else "仅今天")+" · 第 ${i+1} / ${items.size} 项"){
            ActionGrid(listOf(
                "目标组次" to {editing=items[i];sheet=null},
                "改名" to {rename=key;sheet=null},
                "替换动作" to {picker="replace:"+key;sheet=null},
                "移除动作" to {remove=key;sheet=null},
                "主要肌群" to {group=key;sheet=null}
            ))
        }
    }
    group?.let{k->Actions("主要肌群",{group=null}){muscles.forEach{m->Action(m){write{exercises().find{it.name==k}?.let{updateExercise(it.copy(muscle=m))}};group=null}}}}
    remove?.let{k->AlertDialog(onDismissRequest={remove=null},title={Text("移除"+s.label(k)+"？")},text={Text("从当前清单移除，已记组仍保留。")},confirmButton={TextButton(onClick={offerUndo(null);save(items.filter{it.key!=k});remove=null}){Text("确认移除")}},dismissButton={TextButton(onClick={remove=null}){Text("取消")}})}
    rename?.let{k->val ex=s.exercises.first{it.name==k}
        var text by rememberSaveable(k){mutableStateOf(s.prefs["display/"+k] ?: s.original(ex))}
        AlertDialog(onDismissRequest={rename=null},title={Text("动作改名")},text={Column{
            OutlinedTextField(text,{text=it},singleLine=true,label={Text("全局显示名")})
            if(s.prefs.containsKey("display/"+k))TextButton(onClick={write{deletePref("display/"+k)};rename=null}){Text("恢复原名 · "+s.original(ex))}
        }},confirmButton={TextButton(enabled=text.isNotBlank(),onClick={write{put(Setting("display/"+k,text.trim()))};rename=null}){Text("保存")}},dismissButton={TextButton(onClick={rename=null}){Text("取消")}})
    }
    if(picker.isNotEmpty()){
        val available=s.exercises.filter{ex->items.none{it.key==ex.name}}
        ExercisePicker(s,available,picker=="add",{picker=""},{term->newName=term}){keys->
            offerUndo(null)
            save(if(picker=="add")items+keys.map{PlanItem(it)} else items.map{if(it.key==picker.removePrefix("replace:"))it.copy(key=keys.single()) else it})
            picker=""
        }
    }
    newName?.let{
        AlertDialog(onDismissRequest={newName=null},title={Text("新建自定义动作")},text={OutlinedTextField(it,{v->newName=v},singleLine=true,label={Text("动作名称")})},
            confirmButton={TextButton(enabled=it.isNotBlank() && !busy,onClick={
                val title=it.trim()
                val replacing=picker.takeIf{v->v.startsWith("replace:")}?.removePrefix("replace:")
                val template=manage
                val created=java.util.UUID.randomUUID().toString()
                val list=if(replacing==null) items+PlanItem(created) else items.map{row->if(row.key==replacing)row.copy(key=created) else row}
                write{
                    addExercise(Exercise(created,displayName=title))
                    if(template)put(Setting("template/"+type,encodePlan(list))) else {
                        if(session && w!=null)active()?.takeIf{it.id==w.id}?.let{live->setPlan(live,list)}
                        else put(Setting(dayPlanKey(today(),kind),encodePlan(list)))
                    }
                }
                if(template)templateDraft=encodePlan(list)
                offerUndo(null);picker="";newName=null
            }){Text("创建并加入")}},dismissButton={TextButton(onClick={newName=null}){Text("取消")}})
    }
    editing?.let { item ->
        var sets by remember(item){mutableStateOf(item.sets.toString())}
        var reps by remember(item){mutableStateOf(item.reps.toString())}
        val a=sets.toIntOrNull()
        val b=reps.toIntOrNull()
        AlertDialog(onDismissRequest={editing=null},title={Text("调整目标")},text={
            Column {
                OutlinedTextField(sets,{sets=it},label={Text("目标组数")},singleLine=true)
                OutlinedTextField(reps,{reps=it},label={Text("每组次数")},singleLine=true)
            }
        },confirmButton={TextButton(enabled=a!=null && a>0 && b!=null && b>0,onClick={
            if(a!=null && b!=null) save(items.map {if(it==item) it.copy(sets=a,reps=b) else it})
            editing=null
        }){Text("保存目标")}},dismissButton={TextButton(onClick={editing=null}){Text("取消")}})
    }
}

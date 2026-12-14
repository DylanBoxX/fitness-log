package local.training.log

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog

fun Screen.matches(ex:Exercise, query:String, muscle:String, equipment:String):Boolean {
    val meta=meta(ex)
    val term=query.trim()
    return (muscle=="全部肌群" || muscle==ex.muscle) &&
        (equipment=="全部器械" || equipment==(meta?.equipment ?: "未指定")) &&
        (label(ex).contains(term,true) || original(ex).contains(term,true) || meta?.aliases?.split("、")?.any {it.contains(term,true)}==true)
}

@Composable fun ExercisePicker(s:Screen, rows:List<Exercise>, multi:Boolean, close:()->Unit,
    custom:((String)->Unit)?=null, pick:(List<String>)->Unit) {
    var query by rememberSaveable {mutableStateOf("")}
    var muscle by rememberSaveable {mutableStateOf("全部肌群")}
    var equipment by rememberSaveable {mutableStateOf("全部器械")}
    var selected by rememberSaveable {mutableStateOf(arrayListOf<String>())}
    Dialog(onDismissRequest=close) {
        Surface(shape=MaterialTheme.shapes.large) {
            Column(Modifier.fillMaxWidth().fillMaxHeight(.88f).imePadding().padding(16.dp)) {
                Section(if(multi) "多选添加动作" else "选择动作")
                OutlinedTextField(query,{query=it},label={Text("搜索名称或别名")},singleLine=true)
                Row {
                    Choice(muscle,listOf("全部肌群")+muscles){muscle=it}
                    Choice(equipment,listOf("全部器械")+s.catalog.values.map {it.equipment}.distinct()){equipment=it}
                }
                val visible=rows.filter {s.matches(it,query,muscle,equipment)}
                LazyColumn(Modifier.weight(1f)) {
                    if(visible.isEmpty()) item {Text("没有匹配动作");if(custom!=null && query.isNotBlank())Action("新建「"+query.trim()+"」"){custom(query.trim())}}
                    items(visible,key={it.name}) { ex ->
                        Column(Modifier.fillMaxWidth().clickable {
                            if(!multi) pick(listOf(ex.name))
                            else selected=ArrayList(if(ex.name in selected) selected-ex.name else selected+ex.name)
                        }.heightIn(min=52.dp).padding(vertical=8.dp)) {
                            Text((if(ex.name in selected) "✓ " else "")+s.label(ex))
                            Text(ex.muscle+" · "+(s.meta(ex)?.equipment ?: "未指定"),style=MaterialTheme.typography.bodySmall)
                        }
                        HorizontalDivider()
                    }
                }
                Row {
                    TextButton(onClick=close){Text("关闭")}
                    if(custom!=null) TextButton(onClick={custom(query.trim())}){Text("自定义动作")}
                    if(multi) TextButton(enabled=selected.isNotEmpty(),onClick={pick(selected)}){Text("添加（${selected.size}）")}
                }
            }
        }
    }
}

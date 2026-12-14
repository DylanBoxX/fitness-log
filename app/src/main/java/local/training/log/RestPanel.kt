package local.training.log

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

fun plateLabel(level:Int,lb:Boolean):String {
    val kg=plateKg(level)+" kg"
    val pounds=platePounds[level-1].toString()+" lb"
    return if(lb)"$pounds  /  $kg" else "$kg  /  $pounds"
}
@Composable fun LevelsDialog(lb:Boolean,close:()->Unit,choose:(Int)->Unit) {
    AlertDialog(onDismissRequest=close,title={Text("选择插销档位")},text={
        LazyColumn { items(19){i -> TextButton(onClick={choose(i+1)},modifier=Modifier.fillMaxWidth()){
            Text("第 ${i+1} 档　"+plateLabel(i+1,lb))
        }} }
    },confirmButton={TextButton(onClick=close){Text("关闭")}})
}
@Composable fun NumberDialog(title:String,initial:String,max:Int,close:()->Unit,save:(Int)->Unit) {
    var raw by rememberSaveable {mutableStateOf(initial)}
    val n=raw.toIntOrNull()?.takeIf {it in 1..max}
    AlertDialog(onDismissRequest=close,title={Text(title)},text={
        OutlinedTextField(raw,{raw=it},singleLine=true,isError=n==null,
            keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Number),label={Text("1 至 $max")})
    },confirmButton={TextButton(enabled=n!=null,onClick={n?.let(save)}){Text("保存")}},
        dismissButton={TextButton(onClick=close){Text("取消")}})
}
@Composable fun RestPanel(rest:SetRest,name:String,busy:Boolean,skip:()->Unit,extend:()->Unit){
    var now by remember(rest.deadline){mutableLongStateOf(System.currentTimeMillis())}
    LaunchedEffect(rest.deadline){while(now<rest.deadline){delay(200);now=System.currentTimeMillis()}}
    val remaining=(rest.deadline-now).coerceAtLeast(0)
    val seconds=(remaining+999)/1000
    Surface(color=Color(0xff10392f),contentColor=Color.White,shape=MaterialTheme.shapes.medium){
        Column(Modifier.fillMaxWidth().padding(12.dp)){
            Text("休息 · $name · 第 ${rest.number} 组")
            Text("%02d:%02d".format(seconds/60,seconds%60),fontSize=40.sp,fontWeight=FontWeight.Bold)
            LinearProgressIndicator(progress={ (remaining.toFloat()/((rest.planned.toLong()+rest.added)*1000)).coerceIn(0f,1f) },
                modifier=Modifier.fillMaxWidth(),color=Color.White,trackColor=Color(0xff547468))
            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){
                Button(enabled=!busy && seconds>0,onClick=extend){Text("加 15 秒")}
                Button(enabled=!busy && seconds>0,onClick=skip){Text("跳过休息")}
            }
        }
    }
}

@Composable fun PlateCorrection(initial:Int,repetitions:Int,lb:Boolean,close:()->Unit,save:(Int,Int)->Unit){
    var level by rememberSaveable {mutableIntStateOf(initial)}
    var raw by rememberSaveable {mutableStateOf(repetitions.toString())}
    val reps=raw.toIntOrNull()?.takeIf {it>0}
    AlertDialog(onDismissRequest=close,title={Text("修改插销组")},text={Column {
        val options=(1..19).map {"第 $it 档　"+plateLabel(it,lb)}
        Choice(options[level-1],options){level=options.indexOf(it)+1}
        OutlinedTextField(raw,{raw=it},label={Text("次数")},singleLine=true,
            keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Number))
    }},confirmButton={TextButton(enabled=reps!=null,onClick={reps?.let {save(level,it)}}){Text("保存")}},
        dismissButton={TextButton(onClick=close){Text("取消")}})
}

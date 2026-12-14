package local.training.log

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.*
import androidx.compose.ui.input.key.*
import androidx.compose.ui.layout.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import kotlinx.coroutines.delay
import kotlin.math.abs
import kotlin.math.roundToInt

class TouchViewport(val scroll:ScrollState) { var frame:LayoutCoordinates?=null }
@Composable fun rememberViewport():TouchViewport {
    val scroll=rememberScrollState()
    return remember(scroll){TouchViewport(scroll)}
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun Actions(title:String,close:()->Unit,context:String="",content:@Composable ColumnScope.()->Unit){
    ModalBottomSheet(onDismissRequest=close,sheetState=rememberModalBottomSheetState(skipPartiallyExpanded=true)){
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start=20.dp,end=20.dp,bottom=20.dp)){
            Row(verticalAlignment=Alignment.CenterVertically){
                Text(title,Modifier.weight(1f),style=MaterialTheme.typography.titleLarge,fontWeight=androidx.compose.ui.text.font.FontWeight.Bold)
                TextButton(onClick=close){Text("关闭")}
            }
            if(context.isNotEmpty())Text(context,style=MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(8.dp))
            content()
        }
    }
}
@Composable fun Action(label:String,perform:()->Unit){
    TextButton(onClick=perform,modifier=Modifier.fillMaxWidth().heightIn(min=48.dp)){Text(label)}
}

@Composable fun ActionGrid(actions:List<Pair<String,()->Unit>>){
    val columns=if(LocalDensity.current.fontScale>1.45f)1 else 2
    Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        actions.chunked(columns).forEach {row->
            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){
                row.forEach{(title,action)->
                    OutlinedButton(onClick=action,modifier=Modifier.weight(1f).heightIn(min=52.dp),shape=MaterialTheme.shapes.medium){
                        Text(title,softWrap=true)
                    }
                }
                if(row.size<columns)Spacer(Modifier.weight(1f))
            }
        }
    }
}

@Composable fun TouchList(ids:List<String>,viewport:TouchViewport,label:(String)->String,detail:(String)->String,
    current:String?,tap:(String)->Unit,options:(String)->Unit,save:(List<String>)->Unit){
    val rowHeight=(64f*LocalDensity.current.fontScale.coerceAtLeast(1f)).dp
    val pitch=with(LocalDensity.current){rowHeight.toPx()}
    val haptic=LocalHapticFeedback.current
    var held by remember(ids){mutableStateOf<String?>(null)}
    var moved by remember {mutableStateOf(false)}
    var origin by remember {mutableFloatStateOf(0f)}
    var finger by remember {mutableFloatStateOf(0f)}
    var initialScroll by remember {mutableIntStateOf(0)}
    val dy=finger-origin+viewport.scroll.value-initialScroll
    val start=ids.indexOf(held)
    val target=if(start<0) -1 else (start+(dy/pitch).roundToInt()).coerceIn(ids.indices)
    val onTap by rememberUpdatedState(tap)
    val onOptions by rememberUpdatedState(options)
    val onSave by rememberUpdatedState(save)
    fun move(from:Int,to:Int){
        if(from!=to && from in ids.indices && to in ids.indices)onSave(ids.toMutableList().apply {add(to,removeAt(from))})
    }
    LaunchedEffect(held,moved){
        if(held!=null && moved)while(true){
            val bounds=viewport.frame?.takeIf {it.isAttached}?.boundsInWindow()
            if(bounds!=null){
                val speed=when {
                    finger<bounds.top+pitch -> -((bounds.top+pitch-finger)/pitch).coerceIn(0f,1f)
                    finger>bounds.bottom-pitch -> ((finger-bounds.bottom+pitch)/pitch).coerceIn(0f,1f)
                    else -> 0f
                }
                if(speed!=0f)viewport.scroll.scrollBy(speed*pitch*0.23f)
            }
            delay(24)
        }
    }
    Column {
        ids.forEachIndexed {idx,id->key(id){
            var frame by remember {mutableStateOf<LayoutCoordinates?>(null)}
            val active=held==id
            val shift=when {
                active && moved -> dy
                moved && start>=0 && idx>start && idx<=target -> -pitch
                moved && start>=0 && idx<start && idx>=target -> pitch
                else -> 0f
            }
            Box(Modifier.fillMaxWidth().height(rowHeight).zIndex(if(active)1f else 0f)
                .onGloballyPositioned {frame=it}
                .pointerInput(ids,id,viewport){
                    awaitEachGesture {
                        val down=awaitFirstDown(requireUnconsumed=false)
                        val press=awaitLongPressOrCancellation(down.id)
                        if(press==null){
                            val up=currentEvent.changes.firstOrNull {it.id==down.id}
                            if(up!=null && !up.pressed && !up.isConsumed &&
                                (up.position-down.position).getDistance()<viewConfiguration.touchSlop){up.consume();onTap(id)}
                            return@awaitEachGesture
                        }
                        origin=(frame?.positionInWindow()?.y ?: 0f)+press.position.y
                        finger=origin;initialScroll=viewport.scroll.value;moved=false;held=id
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        try {
                            while(true){
                                val event=awaitPointerEvent(PointerEventPass.Initial)
                                val e=event.changes.firstOrNull{it.id==down.id} ?: break
                                if(e.isConsumed || event.changes.count{it.pressed}>1)break
                                finger=(frame?.positionInWindow()?.y ?: 0f)+e.position.y
                                if(abs(finger-origin)>viewConfiguration.touchSlop)moved=true
                                if(!e.pressed){
                                    e.consume()
                                    if(moved)move(idx,(idx+((finger-origin+viewport.scroll.value-initialScroll)/pitch).roundToInt()).coerceIn(ids.indices))
                                    else onOptions(id)
                                    break
                                }
                                e.consume()
                            }
                        } finally {held=null;moved=false}
                    }
                }.semantics(mergeDescendants=true){
                    onClick {onTap(id);true}
                    onLongClick("操作"){onOptions(id);true}
                    customActions=buildList{
                        if(idx>0)add(CustomAccessibilityAction("上移"){move(idx,idx-1);true})
                        if(idx<ids.lastIndex)add(CustomAccessibilityAction("下移"){move(idx,idx+1);true})
                    }
                }.onPreviewKeyEvent {e->
                    val up=e.type==KeyEventType.KeyUp
                    when(e.key){
                        Key.Enter,Key.DirectionCenter->{if(up)onTap(id);true}
                        Key.Menu->{if(up)onOptions(id);true}
                        Key.DirectionUp,Key.DirectionDown->if(e.isAltPressed){
                            if(e.type==KeyEventType.KeyDown && e.nativeKeyEvent.repeatCount==0)
                                move(idx,idx+if(e.key==Key.DirectionUp)-1 else 1)
                            true
                        }else false
                        else->false
                    }
                }.focusable()){
                Surface(Modifier.fillMaxSize().graphicsLayer{translationY=shift;scaleX=if(active)1.015f else 1f}
                    .padding(vertical=3.dp).shadow(if(active)8.dp else 0.dp,MaterialTheme.shapes.medium),
                    shape=MaterialTheme.shapes.medium,color=if(current==id)MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainerLow){
                    Row(Modifier.fillMaxSize().padding(horizontal=14.dp),verticalAlignment=Alignment.CenterVertically){
                        Text((if(current==id)"当前 · " else "")+label(id),Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                        Text(detail(id),style=MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }}
    }
}

package local.training.log

import android.content.ContentResolver
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Locale

data class Photo(val uri:Uri,val name:String,val day:String,val source:String)
private data class Scan(val photos:List<Photo>,val errors:Int)
private fun photo(r:ContentResolver,uri:Uri,name:String,modified:Long):Photo {
    val shot=runCatching {
        r.openInputStream(uri)?.use {stream->
            val exif=ExifInterface(stream)
            exif.getAttribute("DateTimeOriginal") ?: exif.getAttribute("DateTimeDigitized")
        }?.let {SimpleDateFormat("yyyy:MM:dd HH:mm:ss",Locale.US).apply {isLenient=false}.parse(it)?.time}
    }.getOrNull()
    val time=shot ?: modified
    return Photo(uri,name,if(time>0) dayName(dayAt(time)) else "日期未知",if(shot!=null) "拍摄日" else if(modified>0) "修改日" else "无日期信息")
}
private fun scan(r:ContentResolver):Scan {
    val out=linkedMapOf<Uri,Photo>()
    var errors=0
    for(grant in r.persistedUriPermissions.filter {it.isReadPermission}) {
        val root=grant.uri
        try {
            if(DocumentsContract.isTreeUri(root)) {
                val pending=java.util.ArrayDeque<String>()
                val seen=HashSet<String>()
                pending.add(DocumentsContract.getTreeDocumentId(root))
                while(pending.isNotEmpty()) {
                    val dir=pending.removeFirst()
                    if(!seen.add(dir)) continue
                    val children=DocumentsContract.buildChildDocumentsUriUsingTree(root,dir)
                    val cols=arrayOf(Document.COLUMN_DOCUMENT_ID,Document.COLUMN_DISPLAY_NAME,Document.COLUMN_MIME_TYPE,Document.COLUMN_LAST_MODIFIED)
                    val cursor=r.query(children,cols,null,null,null) ?: error("目录不可读")
                    cursor.use { c->while(c.moveToNext()) {
                        val id=c.getString(0)
                        val mime=c.getString(2).orEmpty()
                        if(mime==Document.MIME_TYPE_DIR) pending.add(id)
                        else if(mime.startsWith("image/")) {
                            val uri=DocumentsContract.buildDocumentUriUsingTree(root,id)
                            out[uri]=photo(r,uri,c.getString(1) ?: id,c.getLong(3))
                        }
                    }}
                }
            } else {
                var name="照片"
                var modified=0L
                var taken=0L
                r.query(root,null,null,null,null)?.use {c->
                    if(c.moveToFirst()) {
                        fun value(col:String)=c.getColumnIndex(col).takeIf {it>=0}?.let { c.getString(it) }
                        name=value(OpenableColumns.DISPLAY_NAME) ?: name
                        modified=value(Document.COLUMN_LAST_MODIFIED)?.toLongOrNull() ?: ((value("date_modified")?.toLongOrNull() ?: 0)*1000)
                        taken=value("datetaken")?.toLongOrNull() ?: 0
                    }
                }
                val p=photo(r,root,name,modified)
                out[root]=if(p.source!="拍摄日" && taken>0) p.copy(day=dayName(dayAt(taken)),source="拍摄日") else p
            }
        } catch(e:Exception) {errors++}
    }
    return Scan(out.values.sortedWith(compareByDescending<Photo>{it.day}.thenBy {it.name}),errors)
}
private fun preview(r:ContentResolver,uri:Uri):Bitmap? {
    val opts=BitmapFactory.Options().apply {inJustDecodeBounds=true}
    r.openInputStream(uri)?.use {BitmapFactory.decodeStream(it,null,opts)}
    opts.inSampleSize=1
    while(maxOf(opts.outWidth,opts.outHeight)/opts.inSampleSize>1600) opts.inSampleSize*=2
    opts.inJustDecodeBounds=false
    val bmp=r.openInputStream(uri)?.use {BitmapFactory.decodeStream(it,null,opts)} ?: return null
    val orientation=runCatching {r.openInputStream(uri)?.use {ExifInterface(it).getAttributeInt("Orientation",1)}}.getOrNull()
    val degrees=when(orientation){3,4->180f;5,6->90f;7,8->270f;else->0f}
    val matrix=Matrix().apply {postRotate(degrees);if(orientation in listOf(2,4,5,7)) postScale(-1f,1f)}
    return if(matrix.isIdentity) bmp else Bitmap.createBitmap(bmp,0,0,bmp.width,bmp.height,matrix,true)
}

@Composable fun Photos() {
    val r=LocalContext.current.contentResolver
    var revision by remember {mutableIntStateOf(0)}
    var notice by remember {mutableStateOf("")}
    var selected by remember {mutableStateOf<Photo?>(null)}
    var revoke by remember {mutableStateOf(false)}
    fun release(uri:Uri) {runCatching {r.releasePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION)}}
    fun take(uri:Uri):Boolean = runCatching {r.takePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION)}.isSuccess
    val tree=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) {u->
        if(u!=null && take(u)) {
            r.persistedUriPermissions.filter {DocumentsContract.isTreeUri(it.uri) && it.uri!=u}.forEach {release(it.uri)}
            notice="目录授权已保存"
        } else notice=if(u==null) "已取消选择" else "未取得持久读取授权"
        revision++
    }
    val multiple=rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) {uris->
        val count=uris.count(::take)
        notice=if(uris.isEmpty()) "已取消选择" else "已保存 $count / ${uris.size} 张的读取授权"
        revision++
    }
    val grants=remember(revision){r.persistedUriPermissions.filter {it.isReadPermission}}
    var result by remember {mutableStateOf<Scan?>(null)}
    LaunchedEffect(revision) {result=null;result=withContext(Dispatchers.IO){scan(r)}}
    LazyColumn(verticalArrangement=Arrangement.spacedBy(12.dp)) {
        item {Text("选择目录后可刷新读取新照片。也可从系统相册多选补入。")}
        item {OutlinedButton(onClick={tree.launch(null)}){Text("选择照片目录")}}
        item {OutlinedButton(onClick={multiple.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))}){Text("系统照片多选")}}
        item {Row {TextButton(onClick={revision++;notice="已刷新"}){Text("刷新照片")};TextButton(enabled=grants.isNotEmpty(),onClick={revoke=true}){Text("管理授权")}}}
        item {Text("目录 ${grants.count {DocumentsContract.isTreeUri(it.uri)}} 个 · 单张授权 ${grants.count {!DocumentsContract.isTreeUri(it.uri)}} 个")}
        if(notice.isNotEmpty()) item {Text(notice)}
        if(result==null) item {Text("读取中…")}
        if((result?.errors ?: 0)>0) item {Text("部分授权已失效，可重新选择或解除授权。")}
        result?.photos?.groupBy {it.day}?.forEach {(day,rows)->
            item { Section(day) }
            items(rows) {p->TextButton(onClick={selected=p}) {Text(p.name+" · "+p.source)}}
        }
    }
    if(revoke) AlertDialog(onDismissRequest={revoke=false},title={Text("读取授权")},text={
        LazyColumn {items(grants) {g->TextButton(onClick={release(g.uri);revision++;notice="已解除读取授权"}) {
            Text("解除 · "+(g.uri.lastPathSegment ?: g.uri.toString()))
        }}}
    },confirmButton={TextButton(onClick={revoke=false}){Text("完成")}})
    selected?.let {p->
        var loaded by remember(p){mutableStateOf(false)}
        var bitmap by remember(p){mutableStateOf<Bitmap?>(null)}
        LaunchedEffect(p){bitmap=withContext(Dispatchers.IO){runCatching {preview(r,p.uri)}.getOrNull()};loaded=true}
        AlertDialog(onDismissRequest={selected=null},title={Text(p.name)},text={
            bitmap?.let { Image(it.asImageBitmap(),p.name,Modifier.fillMaxWidth().heightIn(max=420.dp)) }
                ?: Text(if(loaded) "照片不可读，请刷新或重新授权" else "读取中…")
        },confirmButton={TextButton(onClick={selected=null}){Text("关闭")}})
    }
}

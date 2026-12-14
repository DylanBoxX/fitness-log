package local.training.log

import android.content.Context

data class CatalogItem(val id:String,val title:String,val aliases:String,val equipment:String,
    val muscle:String,val legacy:String,val load:String)

fun loadCatalog(ctx:Context) = ctx.assets.open("strength_catalog.tsv").bufferedReader(Charsets.UTF_8).useLines { lines ->
    lines.drop(1).map { line ->
        val c=line.split('\t')
        CatalogItem(c[0],c[1],c[2],c[3],c[4],c[5],c[6])
    }.toList()
}

fun Screen.meta(ex:Exercise) = catalog[ex.builtinId]
fun Screen.original(ex:Exercise)=meta(ex)?.title ?: ex.displayName ?: ex.name
fun Screen.label(ex:Exercise)=(prefs["display/"+ex.name] ?: original(ex)) + if(ex.builtinId==null)"（自定义）" else ""
fun Screen.label(key:String) = exercises.find {it.name==key}?.let {label(it)} ?: key

fun JournalDao.customKey(title:String):String {
    val key=java.util.UUID.randomUUID().toString()
    addExercise(Exercise(key,displayName=title))
    return key
}

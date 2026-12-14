package local.training.log

import android.content.Context
import androidx.room.*
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Entity(indices=[Index(value=["builtinId"], unique=true)])
data class Exercise(@PrimaryKey val name: String, @ColumnInfo(defaultValue="'其他'") val muscle: String = "其他", val builtinId:String?=null, val displayName:String?=null)

@Entity
data class Workout(@PrimaryKey(autoGenerate = true) val id: Long = 0,
    val started: Long, val ended: Long? = null, val exercise: String? = null,
    val kg: String = "0", val reps: Int = 8, val deadline: Long = 0,
    @ColumnInfo(defaultValue="'自由'") val kind: String = "自由",
    @ColumnInfo(defaultValue="'[]'") val plan: String = "[]")

@Entity(primaryKeys = ["workout", "exercise", "number"])
data class Entry(val workout: Long, val exercise: String, val number: Int,
    val kg: String, val reps: Int, @ColumnInfo(defaultValue="'其他'") val muscle: String = "其他")

@Entity data class Setting(@PrimaryKey val key: String, val value: String)
@Entity(primaryKeys=["day","name"]) data class Measure(val day: Long, val name: String, val value: String)

@Entity(primaryKeys=["workout","exercise","number"])
data class SetRest(val workout:Long,val exercise:String,val number:Int,val recordedAt:Long,
    val planned:Int,val added:Int=0,val actual:Int?=null,val outcome:String?=null,val interval:Long?=null,val skipped:Boolean=false) {
    val deadline get()=recordedAt+(planned.toLong()+added)*1000
}

@Dao
interface JournalDao {
    @Insert(onConflict = OnConflictStrategy.IGNORE) fun addExercise(item: Exercise)
    @Update fun updateExercise(item: Exercise)
    @Insert(onConflict = OnConflictStrategy.REPLACE) fun put(setting: Setting)
    @Query("SELECT * FROM Setting") fun settings(): List<Setting>
    @Query("SELECT * FROM Measure ORDER BY day DESC,name") fun measures(): List<Measure>
    @Query("DELETE FROM Measure WHERE day=:day") fun clearMeasures(day: Long)
    @Insert fun addMeasures(rows: List<Measure>)
    @Query("SELECT * FROM Entry ORDER BY workout, rowid") fun allEntries(): List<Entry>
    @Query("SELECT * FROM Exercise ORDER BY rowid") fun exercises(): List<Exercise>
    @Insert fun start(item: Workout): Long
    @Update fun update(item: Workout)
    @Query("SELECT * FROM Workout WHERE ended IS NULL ORDER BY id DESC LIMIT 1") fun active(): Workout?
    @Query("SELECT * FROM Workout WHERE ended IS NOT NULL ORDER BY ended DESC,id DESC") fun history(): List<Workout>
    @Query("SELECT * FROM SetRest") fun rests():List<SetRest>
    @Query("SELECT * FROM SetRest WHERE workout=:id ORDER BY rowid DESC LIMIT 1") fun latestRest(id:Long):SetRest?
    @Insert fun insertRest(r:SetRest)
    @Update fun updateRest(r:SetRest)
    @Delete fun removeRest(r:SetRest)
    @Delete fun removeEntry(e:Entry)
    @Query("DELETE FROM Setting WHERE `key`=:key") fun deletePref(key:String)
    @Query("SELECT value FROM Setting WHERE `key`=:key") fun pref(key:String):String?
    @Query("DELETE FROM Setting WHERE substr(`key`,1,length(:prefix))=:prefix") fun forget(prefix:String)
    @Insert fun record(item: Entry)
    @Update fun correct(item: Entry)
    @Query("SELECT * FROM Entry WHERE workout=:id ORDER BY rowid") fun entries(id: Long): List<Entry>
    @Query("""SELECT * FROM Entry WHERE exercise=:name AND workout=(
        SELECT w.id FROM Workout w JOIN Entry e ON e.workout=w.id
        WHERE w.ended IS NOT NULL AND e.exercise=:name ORDER BY w.ended DESC,w.id DESC LIMIT 1
        ) ORDER BY number""") fun previous(name: String): List<Entry>
}

@Database(entities = [Workout::class, Entry::class, Exercise::class,Setting::class,Measure::class,SetRest::class], version = 4, exportSchema = false)
abstract class Journal : RoomDatabase() {
    abstract fun dao(): JournalDao
    companion object {
        @Volatile private var instance: Journal? = null
        fun open(ctx: Context) = instance ?: synchronized(this) {
            instance ?: Room.databaseBuilder(ctx.applicationContext, Journal::class.java, "training.db")
                .addMigrations(object : Migration(1,2) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("ALTER TABLE Workout ADD COLUMN kind TEXT NOT NULL DEFAULT '自由'")
                        db.execSQL("ALTER TABLE Workout ADD COLUMN plan TEXT NOT NULL DEFAULT '[]'")
                        db.execSQL("ALTER TABLE Entry ADD COLUMN muscle TEXT NOT NULL DEFAULT '其他'")
                        db.execSQL("ALTER TABLE Exercise ADD COLUMN muscle TEXT NOT NULL DEFAULT '其他'")
                        db.execSQL("CREATE TABLE Setting (`key` TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL)")
                        db.execSQL("CREATE TABLE Measure (day INTEGER NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(day,name))")
                        for ((name, muscle) in builtinMuscles) {
                            db.execSQL("UPDATE Exercise SET muscle=? WHERE name=?", arrayOf(muscle,name))
                            db.execSQL("UPDATE Entry SET muscle=? WHERE exercise=?", arrayOf(muscle,name))
                        }
                    }
                }, object : Migration(2,3) {
                    override fun migrate(db: SupportSQLiteDatabase) {
                        db.execSQL("ALTER TABLE Exercise ADD COLUMN builtinId TEXT")
                        db.execSQL("ALTER TABLE Exercise ADD COLUMN displayName TEXT")
                        db.execSQL("CREATE UNIQUE INDEX index_Exercise_builtinId ON Exercise(builtinId)")
                    }
                },object:Migration(3,4) {
                    override fun migrate(db:SupportSQLiteDatabase) {
                        db.execSQL("CREATE TABLE SetRest(workout INTEGER NOT NULL,exercise TEXT NOT NULL,number INTEGER NOT NULL,recordedAt INTEGER NOT NULL,planned INTEGER NOT NULL,added INTEGER NOT NULL,actual INTEGER,outcome TEXT,interval INTEGER,skipped INTEGER NOT NULL,PRIMARY KEY(workout,exercise,number))")
                        // v1.2 always started a 90-second timer when recording. Only a live deadline has a recoverable origin.
                        db.execSQL("""INSERT INTO SetRest(workout,exercise,number,recordedAt,planned,added,skipped)
                            SELECT e.workout,e.exercise,e.number,w.deadline-90000,90,0,0 FROM Workout w JOIN Entry e ON e.workout=w.id
                            WHERE w.ended IS NULL AND w.deadline>0 AND e.rowid=(SELECT MAX(rowid) FROM Entry WHERE workout=w.id)""")
                    }
                }).build().also { instance = it }
        }
    }
}

fun kilograms(text: String): String? {
    if (!text.matches(Regex("[0-9]+(?:\\.[0-9]+)?"))) return null
    return text.toBigDecimalOrNull()?.stripTrailingZeros()?.toPlainString()
}

data class Screen(val active: Workout?, val exercises: List<Exercise>, val entries: List<Entry>,
    val previous: List<Entry>, val history: List<Workout>, val all: List<Entry>,
    val prefs: Map<String,String>, val measures: List<Measure>, val catalog:Map<String,CatalogItem> = emptyMap(),val rests:List<SetRest> = emptyList()) {
    val current get() = entries.filter { it.exercise == active?.exercise }
}

class Store(private val db: Journal, private val catalog:List<CatalogItem>) {
    val dao = db.dao()
    fun load(): Screen {
        val active = dao.active()
        return Screen(active, dao.exercises(), active?.let { dao.entries(it.id) }.orEmpty(),
            active?.exercise?.let(dao::previous).orEmpty(), dao.history(), dao.allEntries(),
            dao.settings().associate { it.key to it.value }, dao.measures(),catalog.associateBy { it.id },dao.rests())
    }
    fun change(action: JournalDao.() -> Unit): Screen = db.runInTransaction(java.util.concurrent.Callable {
        dao.action()
        load()
    })
    fun seed() = change {
        expireRest(System.currentTimeMillis())
        val existing=exercises()
        val ids=existing.mapNotNull { it.builtinId }.toSet()
        val used=existing.mapTo(mutableSetOf()) { it.name }
        for (item in catalog.filter { it.id !in ids }) {
            val legacy=existing.find { item.legacy.isNotEmpty() && it.name==item.legacy }
            if (legacy!=null) {
                val muscle=if(legacy.muscle==builtinMuscles[item.legacy]) item.muscle else legacy.muscle
                updateExercise(legacy.copy(builtinId=item.id,muscle=muscle))
            }
            else {
                var key=item.legacy.ifEmpty { "@exercise/"+item.id }
                while (!used.add(key)) key+="~"
                addExercise(Exercise(key,item.muscle,item.id))
            }
        }
        if (settings().none { it.key=="anchor" }) put(Setting("anchor",today().toString()))
    }
}

fun JournalDao.selectExercise(w: Workout, name: String) {
    if (w.exercise == name) return
    stashDraft(w)
    val base = entries(w.id).lastOrNull { it.exercise == name } ?: previous(name).firstOrNull()
    val draft=pref("draft/${w.id}/$name")?.split("|")
    val plan=encodePlan((planItems(w.plan)+PlanItem(name)).distinctBy { it.key })
    update(w.copy(exercise=name,kg=draft?.firstOrNull() ?: base?.kg ?: "0",
        reps=draft?.getOrNull(1)?.toIntOrNull() ?: base?.reps ?: planItems(plan).first {it.key==name}.reps,plan=plan))
    put(Setting(dayPlanKey(dayAt(w.started),w.kind),plan))
}

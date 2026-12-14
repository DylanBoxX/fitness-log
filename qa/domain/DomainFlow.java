package local.training.domainqa;

import android.app.Instrumentation;
import android.os.Bundle;
import android.database.sqlite.SQLiteDatabase;
import local.training.log.*;
import java.util.*;
import static local.training.log.TrainingKt.*;

public final class DomainFlow extends Instrumentation {
    private final StringBuilder log=new StringBuilder();
    private String mode;
    public void onCreate(Bundle args){super.onCreate(args);mode=args.getString("stage","");start();}
    private void check(boolean good,String text){if(!good)throw new AssertionError(text);log.append("PASS ").append(text).append('\n');}
    private Workout workout(long start,long end,String kind,String plan){
        return new Workout(0,start,end,null,"0",8,0,kind,plan);
    }
    private long noon(long day) throws Exception {
        return new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm",Locale.US).parse(dayName(day)+" 12:00").getTime();
    }
    private void legacy(){
        try(SQLiteDatabase db=SQLiteDatabase.openDatabase(getTargetContext().getDatabasePath("training.db").getPath(),null,SQLiteDatabase.OPEN_READWRITE)){
            check(db.getVersion()==1,"installed baseline actually created Room schema 1");
            db.beginTransaction();
            try{
                db.execSQL("INSERT INTO Workout(id,started,ended,exercise,kg,reps,deadline) VALUES(-91,946684800000,946685400000,'划船','10',3,0)");
                db.execSQL("INSERT INTO Entry(workout,exercise,number,kg,reps) VALUES(-91,'划船',1,'10',3)");
                db.setTransactionSuccessful();
            }finally{db.endTransaction();}
        }
    }
    private void expanded() throws Exception {
        Journal db=Journal.Companion.open(getTargetContext()); Store store=new Store(db,CatalogKt.loadCatalog(getTargetContext()));store.seed();
        JournalDao dao=db.dao();
        check(dao.entries(-91).size()==1 && dao.entries(-91).get(0).getMuscle().equals("背"),"schema 1 workout/entry survived upgrade with correct muscle");
        if(dao.settings().stream().anyMatch(x->x.getKey().equals("qa/expanded")))throw new IllegalStateException("fixture already exists");
        long d=monday(today())-7;
        String a="验收推举",b="验收俯卧撑"; long t=noon(d),u=noon(d+2);
        db.beginTransaction();
        try {
            dao.addExercise(new Exercise(a,"肩",null,null));dao.addExercise(new Exercise(b,"胸",null,null));
            Screen before=store.load();
            String saved=encodePlan(template(before,"推"));
            dao.put(new Setting("template/推",packed(Arrays.asList(a,b))));
            Screen s=store.load();
            check(template(s,"推").equals(Arrays.asList(new PlanItem(a,3,8),new PlanItem(b,3,8))),"edited push template available for next workout");
            long id=dao.start(workout(t,t+1500000,"推",encodePlan(template(s,"推"))));
            Workout w=dao.history().stream().filter(x->x.getId()==id).findFirst().get();
            dao.record(new Entry(id,a,1,"40",8,"肩"));
            setPlan(dao,w,Arrays.asList(new PlanItem(b,3,8)),"拉");
            check(dao.entries(id).get(0).getExercise().equals(a) && template(store.load(),"推").equals(Arrays.asList(new PlanItem(a,3,8),new PlanItem(b,3,8))),"temporary removal/replacement and type change preserved recorded owner and template");
            dao.record(new Entry(id,a,2,"42.5",6,"肩"));
            dao.record(new Entry(id,b,1,"0",12,"胸"));
            long id2=dao.start(workout(u,u+600000,"推",encodePlan(template(store.load(),"推"))));
            dao.record(new Entry(id2,a,1,"45",5,"肩"));
            dao.updateExercise(new Exercise(a,"胸",null,null));
            check(dao.entries(id2).get(0).getMuscle().equals("肩"),"later muscle reassignment preserves historical attribution");
            dao.put(new Setting("template/推",saved));
            dao.put(new Setting("dimensions",packed(Arrays.asList("前臂围"))));
            dao.addMeasures(Arrays.asList(new Measure(d,"体重","70.3")));
            dao.clearMeasures(d);
            dao.addMeasures(Arrays.asList(new Measure(d,"体重","70.1"),new Measure(d,"前臂围","27.5"),new Measure(d,"腰围","80"),new Measure(d+2,"体重","69.9")));
            Screen after=store.load();
            check(after.getMeasures().stream().filter(x->x.getDay()==d).count()==3 && after.getMeasures().stream().anyMatch(x->x.getValue().equals("70.1")),"daily edit, custom circumferences and two dates preserved");
            Summary day=summary(after,d,d),week=summary(after,d,d+6);
            check(day.getMs()==1500000 && day.getRows().size()==3 && day.getReps()==26 && day.getVolume().equals("575"),"day 25 minutes / 3 sets / 26 repetitions / 575 kg");
            check(week.getMs()==2100000 && week.getRows().size()==4 && week.getReps()==31 && week.getVolume().equals("800"),"week 35 minutes / 4 sets / 31 repetitions / 800 kg");
            check(week.getRows().stream().filter(e->e.getMuscle().equals("肩")).count()==3,"shoulder 3 sets; chest bodyweight 1 set");
            check(dao.previous(a).size()==1 && dao.previous(a).get(0).getKg().equals("45"),"latest finished workout is exercise-specific across dates");
            dao.put(new Setting("anchor",String.valueOf(d)));dao.put(new Setting("first","拉"));
            check(kind(store.load(),d).equals("拉") && kind(store.load(),d+1).equals("腿") && kind(store.load(),d+2).equals("休") && kind(store.load(),d+3).equals("推") && kind(store.load(),d+4).equals("拉"),"four-day rotation continues across repeated cycles");
            dao.put(new Setting("day/"+(d+2),"腿"));
            check(kind(store.load(),d+2).equals("腿") && kind(store.load(),d+3).equals("推"),"single-day override preserves next day rotation");
            dao.put(new Setting("qa/expanded","1"));
            log.append("Synthetic fixture days ").append(dayName(d)).append(" and ").append(dayName(d+2)).append('\n');
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    public void onStart(){
        int code=-1;
        try{
            if(mode.equals("synthetic-v1"))legacy();
            else if(mode.equals("synthetic-v2"))expanded();
            else throw new IllegalArgumentException("Specify an isolated fixture stage");
        }catch(Throwable e){log.append(android.util.Log.getStackTraceString(e));code=0;}
        Bundle out=new Bundle();out.putString("stream",log.toString());finish(code,out);
    }
}

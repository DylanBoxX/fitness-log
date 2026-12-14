package local.training.catalogqa;

import android.app.Instrumentation;
import android.os.Bundle;
import android.database.sqlite.SQLiteDatabase;
import local.training.log.*;
import java.util.*;
import static local.training.log.TrainingKt.*;

public class CatalogProbe extends Instrumentation {
    String stage;
    void result(String message) {
        Bundle data=new Bundle();
        data.putString("check",message);
        sendStatus(1,data);
    }
    void check(boolean ok,String message) {
        if (!ok) throw new AssertionError(message);
        result("PASS "+message);
    }
    public void onCreate(Bundle args) {super.onCreate(args);stage=args.getString("stage");start();}
    void baseline() {
        try(SQLiteDatabase db=SQLiteDatabase.openDatabase(getTargetContext().getDatabasePath("training.db").getPath(),null,SQLiteDatabase.OPEN_READWRITE)) {
            check(db.getVersion()==2,"1.1 created schema 2");
            db.beginTransaction();
            try {
                db.execSQL("INSERT INTO Exercise(name,muscle) VALUES('插销高位下拉','其他')");
                db.execSQL("INSERT INTO Workout(id,started,ended,exercise,kg,reps,deadline,kind,plan) VALUES(701,1000000,1100000,'卧推','40',8,0,'推','[]')");
                db.execSQL("INSERT INTO Entry VALUES(701,'卧推',1,'40',8,'胸')");
                db.execSQL("INSERT INTO Entry VALUES(701,'插销高位下拉',1,'7.5',4,'其他')");
                db.execSQL("INSERT OR REPLACE INTO Setting VALUES(?,?)", new Object[]{"template/推",new org.json.JSONArray(Arrays.asList("卧推","插销高位下拉")).toString()});
                db.execSQL("INSERT INTO Workout(id,started,ended,exercise,kg,reps,deadline,kind,plan) VALUES(702,2000000,NULL,'卧推','12.5',9,0,'推',?)",new Object[]{new org.json.JSONArray(Arrays.asList("卧推")).toString()});
                db.setTransactionSuccessful();
            } finally {db.endTransaction();}
            result("Fixture 701: bench 40 x 8, same-title custom 7.5 x 4; active 702: 12.5 x 9 and legacy push template");
        }
    }
    void upgraded() {
        Journal db=Journal.Companion.open(getTargetContext());
        Store store=new Store(db,CatalogKt.loadCatalog(getTargetContext()));
        Screen s=store.seed();
        JournalDao d=db.dao();
        Map<String,Exercise> byId=new HashMap<>();
        for(Exercise e:s.getExercises()) if(e.getBuiltinId()!=null) byId.put(e.getBuiltinId(),e);
        check(byId.size()==49 && s.getExercises().size()==50,"49 stable built-ins and one legacy custom");
        String[][] cases={
            {"selector_lat_pulldown","背","插销","插销高位下拉","高位下拉","插销下拉"},
            {"barbell_bench_press","胸","杠铃","杠铃卧推","卧推","平板卧推"},
            {"leg_press_plate","腿","挂片","倒蹬（腿举）","倒蹬","腿举","腿推"},
            {"plate_iso_shoulder_press","肩","挂片","左右独立挂片坐姿推肩机","挂片推肩","坐姿推肩","独立臂推肩"}};
        for(String[] c:cases){
            Exercise e=byId.get(c[0]);
            for(int i=3;i<c.length;i++)
                check(ExercisePickerKt.matches(s,e,c[i],c[1],c[2]) && !ExercisePickerKt.matches(s,e,c[i],"核心",c[2]) && !ExercisePickerKt.matches(s,e,c[i],c[1],"自重"),"search/filter "+c[i]+" "+c[1]+"/"+c[2]);
        }
        check(byId.get("barbell_bench_press").getName().equals("卧推") && d.previous("卧推").get(0).getKg().equals("40"),"legacy bench key and last result");
        check(d.previous("插销高位下拉").get(0).getKg().equals("7.5") && d.previous(byId.get("selector_lat_pulldown").getName()).isEmpty(),"same-title custom and new built-in have separate history");
        if(stage.equals("restart")) {
            check(d.entries(702).size()==1 && d.entries(702).get(0).getExercise().equals(byId.get("plate_iso_shoulder_press").getName()),"owner survived process restart");
            check(template(s,"拉").get(0).getSets()==5 && template(s,"拉").get(0).getReps()==6,"saved template targets/order survived restart");
            return;
        }
        Workout w=d.active();
        check(w.getId()==702 && w.getKg().equals("12.5") && w.getReps()==9,"1.1 active workout restored");
        List<PlanItem> original=template(s,"推");
        check(original.size()==2 && original.get(1).getKey().equals("插销高位下拉"),"legacy string-array template preserved");
        String shoulder=byId.get("plate_iso_shoulder_press").getName();
        String leg=byId.get("leg_press_plate").getName();
        List<PlanItem> mixed=Arrays.asList(new PlanItem(shoulder,4,8),new PlanItem(leg,5,6));
        setPlan(d,w,mixed,"推");
        JournalKt.selectExercise(d,d.active(),shoulder);
        check(d.active().getReps()==8,"target reps in first set");
        d.record(new Entry(702,shoulder,1,"20",8,"肩"));
        List<PlanItem> edited=Arrays.asList(mixed.get(1),new PlanItem("卧推",4,8));
        setPlan(d,d.active(),edited,"推");
        check(d.active().getExercise()==null && d.entries(702).get(0).getExercise().equals(shoulder),"reorder/replacement preserves recorded owner");
        setPlan(d,d.active(),edited.subList(0,1),"推");
        Screen changed=store.load();
        check(template(changed,"推").equals(original) && planItems(d.active().getPlan()).size()==1,"temporary removal leaves default template untouched");
        d.put(new Setting("template/拉",d.active().getPlan()));
        check(new Summary(Collections.emptyList(),d.entries(702)).getVolume().equals("160") && d.entries(702).size()==1,"per-side 20 kg x 8 = 160 kg, one symmetrical set");
        JournalKt.selectExercise(d,d.active(),leg);
        check(d.active().getReps()==6,"edited target prefill");
    }
    List<android.view.accessibility.AccessibilityNodeInfo> nodes() {
        List<android.view.accessibility.AccessibilityNodeInfo> found=new ArrayList<>();
        collect(getUiAutomation().getRootInActiveWindow(),found);
        return found;
    }
    void collect(android.view.accessibility.AccessibilityNodeInfo n,List<android.view.accessibility.AccessibilityNodeInfo> found) {
        if(n==null)return;
        found.add(n);
        for(int i=0;i<n.getChildCount();i++)collect(n.getChild(i),found);
    }
    android.view.accessibility.AccessibilityNodeInfo find(String text) {
        long end=android.os.SystemClock.elapsedRealtime()+110000;
        do {
            for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if(text.contentEquals(n.getText()==null?"":n.getText()))return n;
            android.os.SystemClock.sleep(250);
        } while(android.os.SystemClock.elapsedRealtime()<end);
        StringBuilder available=new StringBuilder();
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes())if(n.getText()!=null)available.append(" / ").append(n.getText());
        throw new AssertionError("Missing UI "+text+"; visible: "+available);
    }
    void click(String text) {
        long until=android.os.SystemClock.elapsedRealtime()+15000;
        do {
            android.view.accessibility.AccessibilityNodeInfo n=find(text);
            while(n!=null && !n.isClickable())n=n.getParent();
            if(n!=null && n.isEnabled() && n.performAction(16))return;
            android.os.SystemClock.sleep(250);
        }while(android.os.SystemClock.elapsedRealtime()<until);
        throw new AssertionError("Click "+text);
    }
    void search(String text) {
        find("搜索名称或别名");
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if(n.isEditable()) {
            Bundle args=new Bundle();
            args.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,text);
            if(n.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,args))return;
        }
        throw new AssertionError("Search input");
    }
    void shot(String name) throws Exception {
        android.graphics.Bitmap frame=getUiAutomation().takeScreenshot();
        try(java.io.FileOutputStream out=new java.io.FileOutputStream(new java.io.File(getTargetContext().getExternalFilesDir(null),name+".png"))){
            if(!frame.compress(android.graphics.Bitmap.CompressFormat.PNG,100,out))throw new AssertionError("Screenshot");
        }
        frame.recycle();
    }
    void ui() throws Exception {
        android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
        getTargetContext().startActivity(intent);
        click("切换动作 · 倒蹬（腿举）");
        search("插销下拉");find("插销高位下拉");shot("01-alias");
        search("独立臂推肩");click("左右独立挂片坐姿推肩机");
        find("第 1 组　20 kg × 8");shot("02-per-side");
        click("推 · 本次安排");find("本次动作");shot("03-plan");
        result("PASS release UI alias selection, per-side historical set and session editor");
    }
    android.view.accessibility.AccessibilityNodeInfo visible(String text) {
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes()){
            if(text.contentEquals(n.getText()==null?"":n.getText()) && n.isVisibleToUser())return n;
        }
        return null;
    }
    void reveal(String text,boolean down) {
        for(int i=0;i<15;i++) {
            if(visible(text)!=null)return;
            for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if(n.isScrollable()){
                n.performAction(down?4096:8192);break;
            }
            android.os.SystemClock.sleep(450);
        }
        throw new AssertionError("Could not scroll to "+text);
    }
    void editUi() throws Exception {
        android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        startActivitySync(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK));
        click("推 · 本次安排");find("本次动作");reveal("多选添加动作",true);click("多选添加动作");
        search("插销下拉");click("插销高位下拉");
        search("平板卧推");click("杠铃卧推");click("添加（2）");
        JournalDao d=Journal.Companion.open(getTargetContext()).dao();
        android.os.SystemClock.sleep(600);
        List<PlanItem> plan=planItems(d.active().getPlan());
        check(plan.size()==4 && plan.get(3).getKey().equals("卧推"),"UI multi-select across categories retains search selections/order");
        shot("04-multi-plan");
        reveal("5 组 × 6 次",false);click("5 组 × 6 次");find("保存目标");
        int index=0;
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if(n.isEditable()) {
            Bundle input=new Bundle();
            input.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,index++==0?"7":"11");
            n.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,input);
        }
        click("保存目标");find("7 组 × 11 次");
        check(planItems(d.active().getPlan()).get(0).getReps()==11,"UI target edit saved");
        click("下移");
        android.os.SystemClock.sleep(800);
        check(planItems(d.active().getPlan()).get(1).getReps()==11,"UI reorder moved complete target");
        finishEdit(d);
    }
    void finishEdit(JournalDao d) throws Exception {
        click("替换");search("飞鸟夹胸");click("绳索夹胸");
        android.os.SystemClock.sleep(700);
        click("移除");
        android.os.SystemClock.sleep(700);
        check(d.entries(702).size()==1 && d.entries(702).get(0).getExercise().contains("plate_iso_shoulder_press"),"UI replacement/removal kept previous set attribution");
        reveal("保存本次为模板",true);click("保存本次为模板");click("保存为腿日模板");
        android.os.SystemClock.sleep(700);
        check(d.settings().stream().anyMatch(x->x.getKey().equals("template/腿") && x.getValue().equals(d.active().getPlan())),"explicit template save copies edited session");
    }
    void catalogUi() throws Exception {
        android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        startActivitySync(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK));
        Journal db=Journal.Companion.open(getTargetContext());
        Store store=new Store(db,CatalogKt.loadCatalog(getTargetContext()));
        Screen screen=store.load();
        String key=screen.getActive().getExercise();
        if(key==null) {
            // The isolated 480 x 854 fixture shows the full-width selector centered at (240,160).
            long until=android.os.SystemClock.elapsedRealtime()+100000;
            while(visible("全部肌群")==null && android.os.SystemClock.elapsedRealtime()<until) {
                android.view.accessibility.AccessibilityNodeInfo selector=visible("选择动作");
                if(selector!=null){ click("选择动作"); }
                else {
                    long down=android.os.SystemClock.uptimeMillis();
                    for(int action:new int[]{0,1}) sendPointerSync(android.view.MotionEvent.obtain(down,android.os.SystemClock.uptimeMillis(),action,240,160,0));
                }
                android.os.SystemClock.sleep(2500);
            }
        } else click("切换动作 · "+CatalogKt.label(screen,key));
        String[][] cases={{"背","插销","插销下拉","插销高位下拉"},{"胸","杠铃","平板卧推","杠铃卧推"},
                {"腿","挂片","腿推","倒蹬（腿举）"},{"肩","挂片","独立臂推肩","左右独立挂片坐姿推肩机"}};
        String priorMuscle="全部肌群",priorEquipment="全部器械";
        for(int i=0;i<cases.length;i++){
            String[] c=cases[i];
            click(priorMuscle);click(c[0]);
            if(!priorEquipment.equals(c[1])){click(priorEquipment);click(c[1]);}
            search(c[2]);find(c[3]);find(c[0]+" · "+c[1]);
            android.os.SystemClock.sleep(3000);
            shot("filtered-"+(i+1));
            result("PASS release UI "+c[2]+" -> "+c[3]+" "+c[0]+"/"+c[1]);
            priorMuscle=c[0];priorEquipment=c[1];
        }
        customDialog(db);
    }
    void customDialog(Journal db) {
        click("自定义动作");find("动作名称");
        long until=android.os.SystemClock.elapsedRealtime()+15000;
        boolean typed=false;
        while(!typed && android.os.SystemClock.elapsedRealtime()<until) {
            for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if(n.isEditable()) {
                Bundle args=new Bundle();args.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,"杠铃卧推");
                typed=n.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,args);
                if(typed)break;
            }
            android.os.SystemClock.sleep(300);
        }
        check(typed,"custom name entered");
        click("保存并选择");find("切换动作 · 杠铃卧推（自定义）");
        check(!db.dao().active().getExercise().equals("卧推") && db.dao().previous("卧推").get(0).getKg().equals("40"),"new custom shares display title without claiming legacy bench history");
    }
    void customUi() {
        android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        startActivitySync(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK));
        click("选择动作");customDialog(Journal.Companion.open(getTargetContext()));
    }
    void historyUi() throws Exception {
        android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        startActivitySync(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK));
        click("结束训练");click("确认结束");click("训练历史");
        java.text.SimpleDateFormat date=new java.text.SimpleDateFormat("yyyy年M月d日 HH:mm",Locale.CHINA);
        click(date.format(new Date(2000000L))+"  ·  查看记录");
        find("左右独立挂片坐姿推肩机 · 第 1 组　20 kg × 8");
        android.os.SystemClock.sleep(4000);shot("history-shoulder");
        click("返回");
        click(date.format(new Date(1000000L))+"  ·  查看记录");
        find("杠铃卧推 · 第 1 组　40 kg × 8");
        find("插销高位下拉（自定义） · 第 1 组　7.5 kg × 4");
        android.os.SystemClock.sleep(4000);shot("history-v11");
        result("PASS history UI retained removed shoulder set and preserved v1.1 bench and same-title custom entries");
    }
    public void onStart() {
        Bundle data=new Bundle();
        try {
            if(stage.equals("baseline")) baseline(); else if(stage.equals("finish-edit")) {
                android.content.Intent intent=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
                startActivitySync(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK));
                click("推 · 本次安排");find("本次动作");finishEdit(Journal.Companion.open(getTargetContext()).dao());
            } else if(stage.equals("custom-ui")) customUi(); else if(stage.equals("history-ui")) historyUi(); else if(stage.equals("catalog-ui")) catalogUi(); else if(stage.equals("edit-ui")) editUi(); else if(stage.equals("ui")) ui(); else upgraded();
            data.putString("result","PASS "+stage);finish(-1,data);
        } catch(Throwable t){data.putString("failure",android.util.Log.getStackTraceString(t));finish(0,data);}
    }
}

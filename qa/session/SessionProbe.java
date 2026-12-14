package local.training.sessionqa;

import android.app.Instrumentation;
import android.os.Bundle;
import android.os.SystemClock;
import android.database.sqlite.SQLiteDatabase;
import local.training.log.*;
import java.util.*;
import static local.training.log.SessionKt.*;

public class SessionProbe extends Instrumentation {
    String stage;
    Journal db; JournalDao dao; Store store;
    static final String BENCH="卧推", SHOULDER="肩推";
    public void onCreate(Bundle args){super.onCreate(args);stage=args.getString("stage");start();}
    long now(){return System.currentTimeMillis();}
    void check(boolean ok,String msg){
        if(!ok)throw new AssertionError(msg);
        Bundle b=new Bundle();b.putString("check",now()+" PASS "+msg);sendStatus(1,b);
    }
    void baseline(){
        try(SQLiteDatabase old=SQLiteDatabase.openDatabase(getTargetContext().getDatabasePath("training.db").getPath(),null,SQLiteDatabase.OPEN_READWRITE)){
            check(old.getVersion()==3,"installed 1.2 initialized schema 3");
            old.beginTransaction();
            try{
                long t=now()-3600000;
                old.execSQL("INSERT INTO Workout(id,started,ended,exercise,kg,reps,deadline,kind,plan) VALUES(1301,?,?,'卧推','32.5',7,0,'推','[]')",new Object[]{t,t+300000});
                old.execSQL("INSERT INTO Entry VALUES(1301,'卧推',1,'32.5',7,'胸')");
                old.execSQL("INSERT INTO Workout(id,started,ended,exercise,kg,reps,deadline,kind,plan) VALUES(1302,?,NULL,'肩推','10',8,?,'推','[]')",new Object[]{t+400000,now()-10000});
                old.execSQL("INSERT INTO Entry VALUES(1302,'卧推',1,'20',8,'胸')");
                old.execSQL("INSERT OR REPLACE INTO Setting VALUES('template/推',?)",new Object[]{new org.json.JSONArray(Arrays.asList(BENCH,SHOULDER)).toString()});
                old.setTransactionSuccessful();
            } finally {old.endTransaction();}
        }
    }
    Workout w(){return dao.active();}
    SetRest r(){return dao.latestRest(w().getId());}
    void record(long t){
        Workout live=w();
        int n=0;for(Entry e:dao.entries(live.getId()))if(e.getExercise().equals(live.getExercise()))n++;
        recordSet(dao,live,n,t);
    }
    void select(String k){JournalKt.selectExercise(dao,w(),k);}
    void draft(String kg,int reps){
        Workout w=w();dao.update(new Workout(w.getId(),w.getStarted(),w.getEnded(),w.getExercise(),kg,reps,w.getDeadline(),w.getKind(),w.getPlan()));
    }
    void startWorkout(){
        dao.put(new Setting("day/"+TrainingKt.today(),"推"));
        begin(dao,store.load(),BENCH,now());
    }
    void waitUntil(long wall){while(now()<wall)SystemClock.sleep(Math.min(150,wall-now()));}
    void setup(){
        check(w().getId()==1302 && dao.entries(1301).get(0).getKg().equals("32.5"),"old 32.5 x 7 preserved; active 1.2 workout restored");
        check(r().getExercise().equals(BENCH) && r().getActual()==90 && r().getOutcome().equals("到点"),"old deadline assigned to actual last entry, independent of selected shoulder");
        check(restOf(store.load(),dao.entries(1301).get(0))==null,"old history without timing stays unknown");
        check(dao.pref("template/推").contains(SHOULDER),"old common plan retained");
        finishSession(dao,w().getId(),now());
        startWorkout();
        check(TrainingKt.planItems(w().getPlan()).size()==2,"home begins using preserved day plan");
        draft("40",8); record(now());long deadline=w().getDeadline();
        draft("42.5",6);select(SHOULDER);draft("17.5",9);select(BENCH);
        check(w().getKg().equals("42.5") && w().getReps()==6 && r().getExercise().equals(BENCH) && w().getDeadline()==deadline && dao.entries(w().getId()).size()==1,"bench -> shoulder -> bench restores drafts, timer owner, deadline and set count");
        select(SHOULDER);check(w().getKg().equals("17.5") && w().getReps()==9,"independent shoulder draft restored");
    }
    void timeline(){
        db.runInTransaction(()->setup());
        long first=r().getRecordedAt();
        waitUntil(first+35000);
        long skip=now();db.runInTransaction(()->adjustRest(dao,r(),false,skip));
        check(r().getPlanned()==90 && r().getActual()==35 && r().getSkipped() && r().getOutcome().equals("跳过"),"real 90s timer skipped at 35s; start="+first+" stop="+skip);
        db.runInTransaction(()->record(now()));long natural=r().getRecordedAt();
        waitUntil(natural+93000);
        db.runInTransaction(()->expireRest(dao,now()));
        check(r().getPlanned()==90 && r().getActual()==90 && !r().getSkipped() && r().getOutcome().equals("到点"),"real natural 90s; late observation "+(now()-natural)+" ms capped at deadline");
        db.runInTransaction(()->{
            record(now());SetRest more=r();adjustRest(dao,more,true,now());
            long start=more.getRecordedAt();
            check(r().getAdded()==15 && r().getPlanned()==90 && r().getDeadline()==start+105000,"+15 preserves planned 90 and moves deadline to 105");
            select(BENCH);record(start+20000);
            List<SetRest> history=dao.rests();
            SetRest prior=history.stream().filter(x->x.getRecordedAt()==start).findFirst().get();
            check(prior.getActual()==20 && prior.getInterval()==20 && prior.getOutcome().equals("提前记组"),"early next set on another exercise settles previous timer");
            undoSet(dao,r(),start+25000);
            check(w().getDeadline()==start+105000 && r().getAdded()==15 && r().getInterval()==null && r().getOutcome()==null,"undo removes false rest/entry and restores previous extended deadline");
            record(start+30000);undoSet(dao,r(),start+110000);
            check(r().getActual()==105 && r().getOutcome().equals("到点") && w().getDeadline()==0,"late undo caps previous extended timer at 105");
            record(start+120000);
            SetRest nat=dao.rests().stream().filter(x->x.getRecordedAt()==natural).findFirst().get();
            check(nat.getInterval()>=93 && nat.getActual()==90,"set-to-set interval distinct from timed rest: "+nat.getInterval()+" vs 90");
            long id=w().getId();finishSession(dao,id,start+130000);
            SetRest last=dao.latestRest(id);
            check(last.getActual()==10 && last.getOutcome().equals("结束训练"),"ending workout settles active rest at 10s");
            startWorkout();
            check(dao.previous(BENCH).size()==2 && restOf(store.load(),dao.previous(BENCH).get(0)).getActual()==35,"previous same-exercise set exposes 35s skipped rest");
            dao.put(new Setting("rest/"+BENCH,"75"));record(now());
            check(r().getPlanned()==75 && dao.pref("rest/"+SHOULDER)==null,"manual per-exercise default 75, independent shoulder 90");
            dao.put(new Setting("pin/"+SHOULDER,"1"));dao.put(new Setting("level/"+SHOULDER,"19"));dao.put(new Setting("lb/"+SHOULDER,"1"));
            select(SHOULDER);record(now());adjustRest(dao,r(),true,now());
            check(dao.entries(w().getId()).get(1).getKg().equals("123.5") && dao.pref("pin/"+BENCH)==null,"plate 19 stores exactly 123.5 kg; ordinary bench mode retained");
            for(int i=1;i<=19;i++)check(plateKg(i).equals(java.math.BigDecimal.valueOf(i*65,1).stripTrailingZeros().toPlainString()) && RestPanelKt.plateLabel(i,true).startsWith(new int[]{14,29,43,57,72,86,100,114,129,143,157,172,186,200,215,229,243,257,272}[i-1]+" lb"),"plate "+i+" "+RestPanelKt.plateLabel(i,true));
            dao.put(new Setting("qa/deadline",Long.toString(w().getDeadline())));
        });
    }
    void restart(){
        check(w().getDeadline()==Long.parseLong(dao.pref("qa/deadline")) && w().getDeadline()>now() && r().getAdded()==15,"same active deadline after force-stop, remaining="+(w().getDeadline()-now())+"ms");
        check(dao.pref("pin/"+SHOULDER).equals("1") && dao.pref("lb/"+SHOULDER).equals("1"),"per-exercise mode and primary unit survived force-stop");
    }
    List<android.view.accessibility.AccessibilityNodeInfo> nodes() {
        List<android.view.accessibility.AccessibilityNodeInfo> found=new ArrayList<>();
        collect(getUiAutomation().getRootInActiveWindow(),found);
        if(found.isEmpty())for(android.view.accessibility.AccessibilityWindowInfo window:getUiAutomation().getWindows())if(window.getType()==1)collect(window.getRoot(),found);
        return found;
    }
    void collect(android.view.accessibility.AccessibilityNodeInfo n,List<android.view.accessibility.AccessibilityNodeInfo> found) {
        if(n==null)return;
        found.add(n);
        for(int i=0;i<n.getChildCount();i++)collect(n.getChild(i),found);
    }
    android.view.accessibility.AccessibilityNodeInfo find(String text) {
        long end=android.os.SystemClock.elapsedRealtime()+65000;
        do {
            for(android.view.accessibility.AccessibilityNodeInfo n:nodes()) if((text.contentEquals(n.getText()==null?"":n.getText()) || text.contentEquals(n.getContentDescription()==null?"":n.getContentDescription())))return n;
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
        android.os.SystemClock.sleep(2500);
        android.graphics.Bitmap frame=getUiAutomation().takeScreenshot();
        try(java.io.FileOutputStream out=new java.io.FileOutputStream(new java.io.File(getTargetContext().getExternalFilesDir(null),name+".png"))){
            if(!frame.compress(android.graphics.Bitmap.CompressFormat.PNG,100,out))throw new AssertionError("Screenshot");
        }
        frame.recycle();
    }
    void openApp(){
        android.content.Intent launch=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
        launch.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK);
        getTargetContext().startActivity(launch);SystemClock.sleep(1800);
    }
    boolean shows(String text){
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes())
            if(n.isVisibleToUser() && text.contentEquals(n.getText()==null?"":n.getText()))return true;
        return false;
    }
    void seek(String text,boolean down){
        for(int i=0;i<14 && !shows(text);i++){
            try(android.os.ParcelFileDescriptor fd=getUiAutomation().executeShellCommand(down?"input swipe 190 655 190 290 300":"input swipe 190 290 190 655 300")){new java.io.FileInputStream(fd.getFileDescriptor()).read();}catch(Exception e){throw new IllegalStateException(e);}
            SystemClock.sleep(600);
        }
        find(text);
    }
    void snapshot(String name,String summary) throws Exception {
        android.view.accessibility.AccessibilityNodeInfo n=find(summary);
        android.graphics.Rect bounds=new android.graphics.Rect();
        n.getBoundsInScreen(bounds);
        android.util.DisplayMetrics dm=getTargetContext().getResources().getDisplayMetrics();
        check(n.isVisibleToUser() && bounds.top>dm.heightPixels/2 && bounds.bottom<=dm.heightPixels+60,
            "fixed summary "+summary+" at "+bounds+" viewport="+dm.widthPixels+"x"+dm.heightPixels);
        shot(name);
    }
    void prepareUi(){
        db.runInTransaction(()->{
            if(w()!=null)finishSession(dao,w().getId(),now());
            String plan=TrainingKt.encodePlan(Arrays.asList(new PlanItem(BENCH,3,8),new PlanItem(SHOULDER,3,11)));
            dao.put(new Setting(dayPlanKey(TrainingKt.today(),"推"),plan));
            dao.put(new Setting("pin/"+BENCH,"0"));dao.put(new Setting("layout/sessionExpanded","false"));
            dao.put(new Setting("pin/"+SHOULDER,"0"));
            dao.put(new Setting("level/"+SHOULDER,"19"));
            dao.put(new Setting("lb/"+SHOULDER,"0"));
            dao.put(new Setting("rest/"+BENCH,"600"));
            startWorkout();draft("40",8);
            select(SHOULDER);draft("18",11);select(BENCH);
        });
    }
    void summaryTest() throws Exception {
        prepareUi();
        openApp();
        click("杠铃卧推 · 记第 1 组");
        find("休息 · 杠铃卧推 · 第 1 组");
        long deadline=w().getDeadline();
        int count=dao.entries(w().getId()).size();
        snapshot("01-normal-rest","40 kg × 8 次");
        try(android.os.ParcelFileDescriptor fd=getUiAutomation().executeShellCommand("wm size 390x844")){
            new java.io.FileInputStream(fd.getFileDescriptor()).read();
        }
        SystemClock.sleep(1800);
        click("展开动作清单 · 2");touch("肩推");
        find("当前 · 肩推");click("收起动作清单 · 2");
        find("休息 · 杠铃卧推 · 第 1 组");
        snapshot("02-shoulder-bench-rest","18 kg × 11 次");
        check(w().getExercise().equals(SHOULDER) && w().getDeadline()==deadline && r().getExercise().equals(BENCH) && !r().getSkipped() && dao.entries(w().getId()).size()==count,"switch preserved source, original deadline="+deadline+", row count and shoulder draft");
        seek("普通模式",true);click("普通模式");click("插销模式");
        String kg="第 19 档 · 123.5 kg  /  272 lb × 11 次";
        String lb="第 19 档 · 272 lb  /  123.5 kg × 11 次";
        find(kg);seek("休息 · 杠铃卧推 · 第 1 组",false);snapshot("03-pin-kg",kg);
        seek("123.5 kg  /  272 lb · 切换主单位",true);click("123.5 kg  /  272 lb · 切换主单位");
        for(int i=0;i<40 && !"1".equals(dao.pref("lb/"+SHOULDER));i++)SystemClock.sleep(200);
        check("1".equals(dao.pref("lb/"+SHOULDER)),"pound preference saved");openApp();snapshot("04-pin-lb",lb);
        check(w().getDeadline()==deadline,"unit changes retained same deadline");
        touch("肩推 · 记第 1 组");for(int i=0;i<40 && dao.entries(w().getId()).size()==count;i++)SystemClock.sleep(250);
        check(dao.entries(w().getId()).get(count).getKg().equals("123.5") && dao.entries(w().getId()).get(count).getReps()==11,"pound-primary fixed button records 123.5 kg x 11 during bench rest");
    }
    void editField(int index,String value){
        List<android.view.accessibility.AccessibilityNodeInfo> edits=new ArrayList<>();
        for(android.view.accessibility.AccessibilityNodeInfo n:nodes())if(n.isEditable())edits.add(n);
        if(index>=edits.size())throw new AssertionError("missing editable field "+index);
        Bundle b=new Bundle();b.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,value);
        check(edits.get(index).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,b),"entered raw text "+value);
    }
    void invalidTest() throws Exception {
        db.runInTransaction(()->{dao.put(new Setting("pin/"+BENCH,"0"));dao.put(new Setting("rest/"+BENCH,"600"));select(BENCH);draft("40",8);});
        openApp();find("40 kg × 8 次");
        seek("40 kg",true);click("40 kg");
        seek("待存次数",true);editField(0,"-1");
        String invalid="请填写有效重量和正整数次数";
        android.view.accessibility.AccessibilityNodeInfo n=find(invalid);
        android.graphics.Rect b=new android.graphics.Rect();n.getBoundsInScreen(b);
        while(n!=null && n.isEnabled())n=n.getParent();
        check(n!=null && !shows("40 kg × 8 次"),"invalid weight disables CTA and clears stale summary");
        int before=dao.entries(w().getId()).size();
        long down=SystemClock.uptimeMillis();
        for(int act:new int[]{0,1})sendPointerSync(android.view.MotionEvent.obtain(down,SystemClock.uptimeMillis(),act,b.centerX(),b.centerY(),0));
        SystemClock.sleep(700);
        check(dao.entries(w().getId()).size()==before,"disabled CTA tap wrote zero rows");
        snapshot("05-invalid",invalid);
        editField(0,"40");editField(1,"0");find(invalid);
        check(!shows("40 kg × 8 次"),"zero reps suppress stale summary");
        editField(1,"8");find("40 kg × 8 次");
        click("完成输入");
        seek("默认休息 600 秒",false);click("默认休息 600 秒");
        find("默认休息（秒）");SystemClock.sleep(1200);editField(0,"95");click("保存");find("默认休息 95 秒");
        check(dao.pref("rest/"+BENCH).equals("95"),"user changed per-action default to 95 seconds in UI");
    }
    void homeTest() throws Exception {
        prepareUi();db.runInTransaction(()->{finishSession(dao,w().getId(),now());dao.put(new Setting("layout/homeExpanded","true"));});
        openApp();find("今日动作");shot("06-home");String template=dao.pref("template/推");
        hold("杠铃卧推");click("替换动作");search("插销下拉");touch("插销高位下拉");
        String key=dayPlanKey(TrainingKt.today(),"推");
        for(int i=0;i<30 && !dao.pref(key).contains("selector_lat_pulldown");i++)SystemClock.sleep(300);
        check(dao.pref(key).contains("selector_lat_pulldown") && template.equals(dao.pref("template/推")),"home replacement changes today only");
        seek("保存到常用计划",true);click("保存到常用计划");touch("保存为推日模板");
        for(int i=0;i<30 && !dao.pref(key).equals(dao.pref("template/推"));i++)SystemClock.sleep(300);
        check(dao.pref(key).equals(dao.pref("template/推")),"explicitly saved to common plan");
        openApp();for(int i=0;i<3 && w()==null;i++){seek("插销高位下拉",false);touch("插销高位下拉");SystemClock.sleep(800);}
        check(w()!=null && w().getExercise().contains("selector_lat_pulldown") && dao.entries(w().getId()).isEmpty(),"home name began correct workout with zero entries");
    }
    void controlsTest() throws Exception {
        prepareUi();openApp();click("杠铃卧推 · 记第 1 组");click("加 15 秒");
        SystemClock.sleep(600);check(r().getAdded()==15,"UI +15 saved");
        click("跳过休息");find("40 kg × 8 次");SystemClock.sleep(800);
        check(r().getSkipped() && r().getOutcome().equals("跳过"),"UI skip recorded");
        click("杠铃卧推 · 记第 2 组");find("休息 · 杠铃卧推 · 第 2 组");SystemClock.sleep(900);
        seek("撤销最后一组 · 杠铃卧推",true);click("撤销最后一组 · 杠铃卧推");SystemClock.sleep(900);
        check(dao.entries(w().getId()).size()==1 && dao.rests().stream().filter(x->x.getWorkout()==w().getId()).count()==1
            && r().getSkipped() && r().getInterval()==null && w().getDeadline()==0,"UI undo removed both records and preserved previous skip with no interval");
        seek("普通模式",false);click("普通模式");click("插销模式");
        SystemClock.sleep(1000);int level=plateLevel(dao.pref("level/"+BENCH));
        seek("第 "+level+" 档",true);click("第 "+level+" 档");click("第 5 档　32.5 kg  /  72 lb");
        find("第 5 档 · 32.5 kg  /  72 lb × 8 次");
        click("增加档位");find("第 6 档 · 39 kg  /  86 lb × 8 次");click("减少档位");find("第 5 档 · 32.5 kg  /  72 lb × 8 次");
        check(dao.pref("level/"+BENCH).equals("5"),"UI direct select and step +/- synchronized with fixed summary");
    }
    void historyTest() throws Exception {
        db.runInTransaction(()->{if(w()!=null)finishSession(dao,w().getId(),now());});
        long id=dao.rests().stream().filter(x->x.getSkipped() && x.getActual()!=null && x.getActual()==35 && x.getPlanned()==90).findFirst().get().getWorkout();
        Workout target=dao.history().stream().filter(x->x.getId()==id).findFirst().get();
        openApp();click("训练历史");
        String label=new java.text.SimpleDateFormat("yyyy年M月d日 HH:mm",Locale.CHINA).format(new Date(target.getStarted()))+"  ·  查看记录";
        seek(label,true);click(label);
        Entry row=dao.entries(id).get(0);
        String expected="杠铃卧推 · 第 1 组　40 kg × 8\n"+restText(restOf(store.load(),row));
        find(expected);
        shot("07-history");
        check(expected.contains("实际 35 秒") && expected.contains("跳过") && expected.contains("至下次记组"),"release history shows stored rest and separate interval per set");
    }
    void shell(String cmd)throws Exception{
        try(android.os.ParcelFileDescriptor p=getUiAutomation().executeShellCommand(cmd);
            java.io.FileInputStream in=new java.io.FileInputStream(p.getFileDescriptor())){
            byte[] buf=new byte[1024];while(in.read(buf)!=-1){}
        }
    }
    void point(long down,int act,float x,float y){
        android.view.MotionEvent e=android.view.MotionEvent.obtain(down,SystemClock.uptimeMillis(),act,x,y,0);
        e.setSource(android.view.InputDevice.SOURCE_TOUCHSCREEN);
        try{if(!getUiAutomation().injectInputEvent(e,true))throw new AssertionError("touch failed");}finally{e.recycle();}
    }
    android.graphics.Rect rect(String label){
        android.graphics.Rect b=new android.graphics.Rect();find(label).getBoundsInScreen(b);return b;
    }
    void touch(String label){android.graphics.Rect b=rect(label);long t=SystemClock.uptimeMillis();point(t,0,b.centerX(),b.centerY());point(t,1,b.centerX(),b.centerY());SystemClock.sleep(600);}
    void hold(String label)throws Exception{
        android.graphics.Rect b=rect(label);int x=b.centerX(),y=b.centerY();
        shell("input swipe "+x+" "+y+" "+x+" "+y+" 1400");SystemClock.sleep(1500);
    }
    List<String> keys(String raw){List<String> out=new ArrayList<>();for(PlanItem p:TrainingKt.planItems(raw))out.add(p.getKey());return out;}
    void drag(String label,int targetY,boolean cancel,int edgeMs) throws Exception{
        android.graphics.Rect b=rect(label);
        int x=b.centerX(),y=b.centerY();
        long t=SystemClock.uptimeMillis();point(t,0,x,y);SystemClock.sleep(900);
        for(int i=1;i<=12;i++){point(t,2,x,y+(targetY-y)*i/12);SystemClock.sleep(35);}
        SystemClock.sleep(edgeMs);point(t,cancel?3:1,x,targetY);SystemClock.sleep(1400);
    }
    void touchTest() throws Exception{
        prepareUi();
        db.runInTransaction(()->{
            List<PlanItem> list=new ArrayList<>();list.add(new PlanItem(BENCH,3,8));list.add(new PlanItem(SHOULDER,3,11));
            for(Exercise e:dao.exercises())if(e.getBuiltinId()!=null && !e.getName().equals(BENCH) && !e.getName().equals(SHOULDER) && list.size()<15)list.add(new PlanItem(e.getName(),3,8));
            TrainingKt.setPlan(dao,w(),list,"推");
            dao.put(new Setting("layout/sessionExpanded","true"));record(now());
        });
        openApp();
        find("当前 · 杠铃卧推");
        long dead=w().getDeadline();long id=w().getId();List<String> before=keys(w().getPlan());
        android.graphics.Rect b=rect("当前 · 杠铃卧推");
        int bottom=rect("40 kg × 8 次").top-44;
        check(bottom>b.centerY(),"gesture viewport from "+b+" to "+bottom);
        drag("当前 · 杠铃卧推",bottom,true,600);
        check(before.equals(keys(w().getPlan())) && w().getDeadline()==dead,"ACTION_CANCEL restored order and countdown");
        shell("input swipe 180 345 180 695 350");SystemClock.sleep(900);
        for(int i=0;i<5 && !shows("当前 · 杠铃卧推");i++)shell("input swipe 180 360 180 705 350");
        drag("当前 · 杠铃卧推",bottom,false,2600);
        List<String> after=keys(w().getPlan());
        check(after.indexOf(BENCH)>=3 && !before.equals(after),"touch drag moved stable bench ID from 0 to "+after.indexOf(BENCH)+"; full order "+after);
        check(w().getDeadline()==dead && r().getExercise().equals(BENCH) && dao.entries(id).size()==1,"drag during rest preserved deadline, owner and group");
        shot("touch-drag");
        touch("撤销排序");for(int i=0;i<30 && !before.equals(keys(w().getPlan()));i++)SystemClock.sleep(400);check(before.equals(keys(w().getPlan())),"undo restored original order");
        openApp();find("当前 · 杠铃卧推");hold("当前 · 杠铃卧推");find("改名");check(!shows("上移") && !shows("下移"),"stationary touch sheet has business actions only");shot("touch-sheet");shell("input keyevent 4");SystemClock.sleep(700);
        touch("肩推");find("当前 · 肩推");check(w().getExercise().equals(SHOULDER)&&w().getDeadline()==dead&&w().getKg().equals("18"),"tap opened shoulder draft instead of menu; previous rest survived");
    }
    void pagesTest() throws Exception{
        db.runInTransaction(()->{if(w()!=null)finishSession(dao,w().getId(),now());dao.put(new Setting("layout/homeExpanded","false"));});
        for(int width:new int[]{360,390}){
            shell("wm size "+width+"x"+(width==360?800:844));SystemClock.sleep(1000);openApp();find("开始训练");
            shot("home-"+width);
            for(String[] pair:new String[][]{{"身体数据","body"},{"训练照片","photos"},{"训练曲线","trends"},{"日报与周报","report"},{"训练历史","history"}}){
                seek(pair[0],true);touch(pair[0]);find("返回");shot(pair[1]+"-"+width);click("返回");find("开始训练");
            }
            click("计划轮换");find("常用计划 · 推");shot("rotation-"+width);click("返回今日清单");
            seek("添加动作",true);click("添加动作");find("搜索名称或别名");shot("library-"+width);click("关闭");
            openApp();
        }
    }
    String dayKey(){return dayPlanKey(TrainingKt.today(),"推");}
    void oneField(String label,String text){
        find(label);
        for(int i=0;i<18;i++){
            for(android.view.accessibility.AccessibilityNodeInfo n:nodes())if(n.isEditable() && n.isVisibleToUser()){
                n.refresh();Bundle b=new Bundle();b.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,text);
                if(n.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,b)){SystemClock.sleep(700);return;}
            }
            SystemClock.sleep(450);
        }
        throw new AssertionError("field "+label);
    }
    void nameTest() throws Exception{
        prepareUi();
        db.runInTransaction(()->{finishSession(dao,w().getId(),now());dao.deletePref("display/"+BENCH);dao.put(new Setting("layout/homeExpanded","true"));dao.put(new Setting("layout/sessionExpanded","true"));dao.put(new Setting("layout/hint","1"));});
        String common=dao.pref("template/推");
        openApp();seek("新建动作",true);click("新建动作");oneField("动作名称","同名验收");touch("创建并加入");SystemClock.sleep(2000);
        List<String> home=keys(dao.pref(dayKey()));
        String custom=home.get(home.size()-1);
        check(dao.exercises().stream().anyMatch(e->custom.equals(e.getName()) && "同名验收".equals(e.getDisplayName())) && common.equals(dao.pref("template/推")),"homepage creation joined today, global library and preserved common template");
        for(int i=0;i<3 && w()==null;i++){seek("杠铃卧推",false);touch("杠铃卧推");SystemClock.sleep(2000);}
        check(w()!=null && BENCH.equals(w().getExercise()),"home tap started bench without recording");find("当前 · 杠铃卧推");
        long id=w().getId();String origKg=w().getKg();int origReps=w().getReps();
        db.runInTransaction(()->{record(now());dao.put(new Setting("rest/"+BENCH,"99"));dao.put(new Setting("level/"+BENCH,"12"));});
        openApp();find("休息 · 杠铃卧推 · 第 1 组");hold("当前 · 杠铃卧推");click("改名");oneField("全局显示名","   ");
        android.view.accessibility.AccessibilityNodeInfo n=find("保存");while(n!=null && n.isEnabled())n=n.getParent();check(n!=null,"blank personal name disabled");
        oneField("全局显示名","我的卧推");touch("保存");SystemClock.sleep(1000);
        check("我的卧推".equals(dao.pref("display/"+BENCH)) && dao.entries(id).get(0).getExercise().equals(BENCH),"rename preserves original history foreign key");
        find("当前 · 我的卧推");shot("rename-session");
        seek("添加动作",true);click("添加动作");search("新测试无结果");click("新建「新测试无结果」");find("动作名称");
        check(nodes().stream().anyMatch(v->"新测试无结果".contentEquals(v.getText()==null?"":v.getText())),"no-result query prefilled in create dialog");oneField("动作名称","同名验收");touch("创建并加入");SystemClock.sleep(2000);
        List<String> training=keys(w().getPlan());String second=training.get(training.size()-1);
        check(!second.equals(custom) && training.contains(custom) && "同名验收（自定义）".equals(CatalogKt.label(store.load(),second)),"training creation added second independent ID with identical name");
        Exercise bench=dao.exercises().stream().filter(e->BENCH.equals(e.getName())).findFirst().get();
        check(ExercisePickerKt.matches(store.load(),bench,"平板卧推","全部肌群","全部器械") && ExercisePickerKt.matches(store.load(),bench,"杠铃卧推","全部肌群","全部器械") && ExercisePickerKt.matches(store.load(),bench,"我的卧推","全部肌群","全部器械"),"original, alias and personal name all match same catalog ID");
        check(dao.pref("rest/"+BENCH).equals("99") && dao.pref("level/"+BENCH).equals("12") && dao.pref("rest/"+second)==null && origKg.equals(w().getKg()) && origReps==w().getReps(),"rest, pin and current draft stay with original exercise");
    }
    void restoreName() throws Exception{
        check("我的卧推".equals(CatalogKt.label(store.load(),BENCH)),"custom display retained after force-stop");
        openApp();hold("当前 · 我的卧推");click("改名");click("恢复原名 · 杠铃卧推");SystemClock.sleep(1000);
        check(dao.pref("display/"+BENCH)==null && CatalogKt.label(store.load(),BENCH).equals("杠铃卧推") && dao.entries(w().getId()).get(0).getExercise().equals(BENCH),"restore name retained original group and default");
    }
    void layoutTest()throws Exception{
        db.runInTransaction(()->{if(w()!=null)finishSession(dao,w().getId(),now());dao.deletePref("layout/modules");dao.put(new Setting("layout/homeExpanded","false"));dao.put(new Setting("layout/hint","1"));});
        shell("wm size 360x800");openApp();find("身体数据");
        String day=dao.pref(dayKey()),template=dao.pref("template/推");
        android.graphics.Rect target=rect("训练照片");drag("身体数据",target.centerY(),false,0);
        for(int i=0;i<40 && dao.pref("layout/modules")==null;i++)SystemClock.sleep(200);
        String saved=dao.pref("layout/modules");check(saved!=null && TrainingKt.names(saved).indexOf("body")==3,"360dp module drag saved stable module order "+saved);
        openApp();find("身体数据");check(rect("训练照片").centerY()<rect("身体数据").centerY(),"reopened home rendered saved module order");
        shot("modules-360");
        touch("计划轮换");find("常用计划 · 推");
        List<String> originals=keys(template);
        if(originals.size()>1){
            String a=CatalogKt.label(store.load(),originals.get(0)),b=CatalogKt.label(store.load(),originals.get(1));
            seek(a,true);seek(b,true);drag(a,rect(b).centerY(),false,0);
            for(int i=0;i<40 && template.equals(dao.pref("template/推"));i++)SystemClock.sleep(200);
            check(!template.equals(dao.pref("template/推")) && Objects.equals(day,dao.pref(dayKey())),"drag in common plan persisted only common plan");
            touch("撤销排序");for(int i=0;i<40 && !originals.equals(keys(dao.pref("template/推")));i++)SystemClock.sleep(200);
            check(originals.equals(keys(dao.pref("template/推"))),"common plan undo restored stable ID order");
        }
    }
    void accessibility()throws Exception{
        prepareUi();db.runInTransaction(()->{dao.put(new Setting("layout/sessionExpanded","true"));});
        openApp();find("当前 · 杠铃卧推");
        android.view.accessibility.AccessibilityNodeInfo n=find("当前 · 杠铃卧推");
        boolean invoked=false;
        while(n!=null && !invoked){
            for(android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction a:n.getActionList())
                if("下移".contentEquals(a.getLabel()==null?"":a.getLabel())){invoked=n.performAction(a.getId());break;}
            n=n.getParent();
        }
        for(int i=0;i<30 && keys(w().getPlan()).indexOf(BENCH)==0;i++)SystemClock.sleep(300);
        check(invoked && keys(w().getPlan()).indexOf(BENCH)==1,"accessibility custom action moved bench down one position");
        hold("当前 · 杠铃卧推");find("改名");check(!shows("下移") && !shows("上移"),"touch action sheet omits both ordering commands");shot("touch-sheet-final");
    }
    void keyboard()throws Exception{
        prepareUi();db.runInTransaction(()->dao.put(new Setting("layout/sessionExpanded","true")));
        openApp();find("当前 · 杠铃卧推");SystemClock.sleep(900);
        int[] codes={android.view.KeyEvent.KEYCODE_DPAD_DOWN,android.view.KeyEvent.KEYCODE_DPAD_UP};
        for(int code:codes){
            SystemClock.sleep(2000);
            boolean focus=false;
            for(int i=0;i<24 && !focus;i++){
                android.view.accessibility.AccessibilityNodeInfo n=find("当前 · 杠铃卧推");
                while(n!=null){n.refresh();if(n.isFocused()){focus=true;break;}n=n.getParent();}
                if(!focus){sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_TAB);SystemClock.sleep(370);}
            }
            check(focus,"Tab traversal focused bench row before Alt+"+(code==20?"Down":"Up"));
            long t=SystemClock.uptimeMillis();
            for(int action:new int[]{0,1}){
                android.view.KeyEvent e=new android.view.KeyEvent(t,SystemClock.uptimeMillis(),action,code,0,
                    android.view.KeyEvent.META_ALT_ON|android.view.KeyEvent.META_ALT_LEFT_ON,
                    android.view.KeyCharacterMap.VIRTUAL_KEYBOARD,0,0,android.view.InputDevice.SOURCE_KEYBOARD);
                check(getUiAutomation().injectInputEvent(e,true),"keyboard injection ACTION_"+action+" keyCode="+code+" META_ALT_ON");
            }
            int expected=code==20?1:0;
            for(int i=0;i<30 && keys(w().getPlan()).indexOf(BENCH)!=expected;i++)SystemClock.sleep(250);
            check(keys(w().getPlan()).indexOf(BENCH)==expected,"keyboard Alt+"+(code==20?"Down":"Up")+" moved bench to index "+expected);
        }
    }
    void visuals()throws Exception{
        try{
            for(String mode:new String[]{"light-360","dark-390","large-360"}){
                boolean dark=mode.startsWith("dark"),large=mode.startsWith("large");
                shell("wm size "+(dark?"390x844":"360x800"));shell("cmd uimode night "+(dark?"yes":"no"));shell("settings put system font_scale "+(large?"1.6":"1.0"));SystemClock.sleep(1600);
                prepareUi();db.runInTransaction(()->{finishSession(dao,w().getId(),now());dao.put(new Setting("layout/homeExpanded","true"));dao.put(new Setting("layout/sessionExpanded","true"));dao.put(new Setting("layout/hint","1"));});
                openApp();find("今日动作");shot("home-"+mode);
                android.content.res.Configuration config=getTargetContext().getResources().getConfiguration();
                check(((config.uiMode&48)==32)==dark && Math.abs(config.fontScale-(large?1.6:1.0))<.03,mode+" system uiMode="+config.uiMode+" fontScale="+config.fontScale);
                db.runInTransaction(()->{startWorkout();draft("40",8);record(now());});openApp();
                find("休息 · 杠铃卧推 · 第 1 组");find("40 kg × 8 次");shot("training-"+mode);
                seek("当前 · 杠铃卧推",true);hold("当前 · 杠铃卧推");find("目标组次");shot("menu-"+mode);
                check(!shows("上移") && !shows("下移"),mode+" no reorder commands in touch sheet");
                seek("主要肌群",true);click("主要肌群");find("胸");click("关闭");
            }
        }finally{shell("settings put system font_scale 1.0");shell("cmd uimode night no");shell("wm size 390x844");}
    }
    void stationary()throws Exception{
        prepareUi();db.runInTransaction(()->{
            List<PlanItem> list=TrainingKt.planItems(w().getPlan());List<PlanItem> larger=new ArrayList<>(list);
            for(Exercise e:dao.exercises())if(e.getBuiltinId()!=null && !larger.stream().anyMatch(row->row.getKey().equals(e.getName())) && larger.size()<12)larger.add(new PlanItem(e.getName(),3,8));
            TrainingKt.setPlan(dao,w(),larger,"推");dao.put(new Setting("layout/sessionExpanded","true"));
        });
        openApp();String order=w().getPlan();
        android.graphics.Rect b=rect("当前 · 杠铃卧推");int x=b.centerX(),y=b.centerY();long t=SystemClock.uptimeMillis();
        point(t,0,x,y);SystemClock.sleep(1000);check(!shows("改名"),"stationary held finger did not open menu before release");
        point(t,1,x,y);find("改名");click("移除动作");find("确认移除");click("取消");SystemClock.sleep(900);
        check(order.equals(w().getPlan()) && dao.entries(w().getId()).isEmpty(),"cancelling removal retained full plan and zero entries");
        shell("input swipe "+x+" "+(y+70)+" "+x+" "+(y-130)+" 180");SystemClock.sleep(800);
        check(!shows("改名") && w().getExercise().equals(BENCH) && order.equals(w().getPlan()),"short scroll neither opened actions nor selected nor reordered");
    }
    android.graphics.Rect touchArea(String label){
        android.view.accessibility.AccessibilityNodeInfo n=find(label);
        while(n.getParent()!=null && !n.isClickable())n=n.getParent();
        n.refresh();android.graphics.Rect b=new android.graphics.Rect();n.getBoundsInScreen(b);return b;
    }
    void largeReach()throws Exception{
        try{
            shell("wm size 360x800");shell("settings put system font_scale 1.6");shell("cmd uimode night no");SystemClock.sleep(1200);
            prepareUi();db.runInTransaction(()->{finishSession(dao,w().getId(),now());dao.put(new Setting("layout/homeExpanded","true"));dao.put(new Setting("layout/sessionExpanded","false"));dao.put(new Setting("layout/hint","1"));});
            String common=dao.pref("template/推");openApp();find("开始训练");
            shell("input swipe 180 625 180 390 350");SystemClock.sleep(900);seek("保存到常用计划",true);
            android.graphics.Rect save=touchArea("保存到常用计划"),start=touchArea("开始训练");
            for(int i=0;i<8 && (save.height()<45 || save.bottom>=start.top-12);i++){
                shell("input swipe 178 610 178 532 360");SystemClock.sleep(850);
                save=touchArea("保存到常用计划");start=touchArea("开始训练");
            }
            check(save.height()>=45 && save.bottom<start.top,"large-home scroll save="+save+" fixed-start="+start+" font="+getTargetContext().getResources().getConfiguration().fontScale);
            shot("large-home-targets");touch("保存到常用计划");find("保存为推日模板");shot("large-save-sheet");click("关闭");
            check(Objects.equals(common,dao.pref("template/推")) && w()==null,"tapping save opened plan chooser; dismiss kept template and did not start workout");
            touch("开始训练");
            for(int i=0;i<30 && w()==null;i++)SystemClock.sleep(300);
            check(w()!=null && dao.entries(w().getId()).isEmpty() && Objects.equals(common,dao.pref("template/推")),"fixed start began workout without modifying common plan");
            String first="杠铃卧推 · 记第 1 组";touch(first);find("休息 · 杠铃卧推 · 第 1 组");
            String second="杠铃卧推 · 记第 2 组";
            boolean sawReps=false;
            for(int i=0;i<25;i++){
                android.graphics.Rect ww=null,rr=null;
                for(android.view.accessibility.AccessibilityNodeInfo node:nodes()){
                    CharSequence desc=node.getContentDescription();
                    if(desc==null || !node.isVisibleToUser())continue;
                    if("增加重量".contentEquals(desc) || "增加次数".contentEquals(desc)){
                        node.refresh();android.graphics.Rect bounds=new android.graphics.Rect();node.getBoundsInScreen(bounds);
                        if("增加重量".contentEquals(desc))ww=bounds;else rr=bounds;
                    }
                }
                if(rr!=null)sawReps=true;
                check(true,"scroll sample "+i+" weight="+ww+" reps="+rr);
                if(ww!=null && rr!=null && ww.height()>=45 && rr.height()>=45 && ww.top>=376 && rr.bottom<=650)break;
                boolean reverse=sawReps && (ww==null || ww.top<376);
                shell(reverse?"input swipe 180 445 180 510 550":"input swipe 180 606 180 531 550");
                SystemClock.sleep(800);
            }
            android.graphics.Rect weight=touchArea("增加重量"),reps=touchArea("增加次数"),cta=touchArea(second);
            check(weight.height()>=45 && reps.height()>=45 && weight.bottom<=reps.top && reps.bottom<=cta.top,"large-training touch areas weight="+weight+" reps="+reps+" fixed="+cta);
            shot("large-training-targets");
            String kg=new java.math.BigDecimal(w().getKg()).add(new java.math.BigDecimal("2.5")).stripTrailingZeros().toPlainString();
            int oldReps=w().getReps();touch("增加重量");find(kg+" kg × "+oldReps+" 次");touch("增加次数");find(kg+" kg × "+(oldReps+1)+" 次");shot("large-training-updated");
            touch(second);for(int i=0;i<30 && dao.entries(w().getId()).size()<2;i++)SystemClock.sleep(300);
            Entry saved=dao.entries(w().getId()).get(1);
            check(saved.getKg().equals(kg) && saved.getReps()==oldReps+1,"large fixed button saved updated "+kg+" kg x "+saved.getReps()+" during rest");
        }finally{shell("settings put system font_scale 1.0");shell("wm size 390x844");}
    }
    void renamedCurve()throws Exception{
        db.runInTransaction(()->{if(w()!=null)finishSession(dao,w().getId(),now());dao.put(new Setting("display/"+BENCH,"我的卧推"));dao.put(new Setting("layout/homeExpanded","false"));});
        Entry old=dao.entries(1301).get(0);
        check(old.getExercise().equals(BENCH) && old.getKg().equals("32.5") && old.getReps()==7 && CatalogKt.label(store.load(),old.getExercise()).equals("我的卧推"),"historical v1.2 32.5 x 7 remains on same ID and resolves personal name");
        openApp();seek("训练曲线",true);touch("训练曲线");find("我的卧推");
        touch("我的卧推");oneField("搜索名称或别名","杠铃卧推");find("杠铃卧推");find("我的卧推");
        for(int i=0;i<24 && shows("哑铃卧推");i++)SystemClock.sleep(300);
        check(!shows("哑铃卧推"),"original search query filtered unrelated dumbbell movement");shot("rename-search-original");touch("我的卧推");find("我的卧推");shot("rename-curve");
        check(dao.entries(1301).get(0).equals(old),"opening original-name search and renamed trend retains old set");
        db.runInTransaction(()->dao.deletePref("display/"+BENCH));
    }
    public void onStart(){
        Bundle out=new Bundle();int result=-1;
        try{
            android.accessibilityservice.AccessibilityServiceInfo info=getUiAutomation().getServiceInfo();info.flags|=android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;getUiAutomation().setServiceInfo(info);
            if("baseline".equals(stage))baseline();else{
                db=Journal.Companion.open(getTargetContext());dao=db.dao();store=new Store(db,CatalogKt.loadCatalog(getTargetContext()));store.seed();
                if("timeline".equals(stage))timeline();else if("restart".equals(stage))restart();else if("summary".equals(stage))summaryTest();else if("invalid".equals(stage))invalidTest();else if("renamedCurve".equals(stage))renamedCurve();else if("largeReach".equals(stage))largeReach();else if("stationary".equals(stage))stationary();else if("visuals".equals(stage))visuals();else if("keyboard".equals(stage))keyboard();else if("accessibility".equals(stage))accessibility();else if("layout".equals(stage))layoutTest();else if("names".equals(stage))nameTest();else if("restore".equals(stage))restoreName();else if("touch".equals(stage))touchTest();else if("pages".equals(stage))pagesTest();else if("home".equals(stage))homeTest();else if("controls".equals(stage))controlsTest();else if("history".equals(stage))historyTest();else throw new IllegalArgumentException(stage);
            }
            out.putString("result","PASS "+stage);
        }catch(Throwable e){out.putString("error",android.util.Log.getStackTraceString(e));result=0;}
        finish(result,out);
    }
}

package local.training.domainqa;


import android.app.Instrumentation;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.graphics.Bitmap;
import android.os.Bundle;


import android.os.Process;
import android.os.SystemClock;
import android.util.Base64;

import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;



/** On-device timer audit. Read-only database access; all workout changes go through the release UI. */
public final class TimerProbe extends Instrumentation {
    private String phase;


    private SQLiteDatabase db;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        phase = args.getString("phase");
        start();
    }
    private JSONObject event(String kind) throws Exception {
        return new JSONObject().put("kind",kind).put("phase",phase).put("pid",Process.myPid())
            .put("wall_ms",System.currentTimeMillis()).put("elapsed_ms",SystemClock.elapsedRealtime());
    }
    private void emit(JSONObject data) {
        Bundle fields=new Bundle();
        fields.putString("timer",data.toString());
        sendStatus(7,fields);
    }
    private static void require(boolean condition,String message) {
        if(!condition)throw new AssertionError(message);
    }
    private void walk(AccessibilityNodeInfo node,List<AccessibilityNodeInfo> result) {
        if(node==null)return;
        result.add(node);
        for(int i=0;i<node.getChildCount();i++)walk(node.getChild(i),result);
    }
    private List<AccessibilityNodeInfo> nodes() {
        List<AccessibilityNodeInfo> result=new ArrayList<>();
        walk(getUiAutomation().getRootInActiveWindow(),result);
        return result;
    }
    private AccessibilityNodeInfo label(String text) {
        long until=SystemClock.elapsedRealtime()+90000;
        do{
            for(AccessibilityNodeInfo n:nodes()){
                if(text.contentEquals(n.getText()==null?"":n.getText()))return n;
            }
            SystemClock.sleep(150);
        }while(SystemClock.elapsedRealtime()<until);
        throw new AssertionError("Missing UI item " + text);
    }
    private void click(String text) {
        AccessibilityNodeInfo n=label(text);
        while(n!=null && !n.isClickable())n=n.getParent();
        require(n!=null && n.performAction(AccessibilityNodeInfo.ACTION_CLICK),"Click "+text);
    }
    private void draft(String open,String kg,String reps) {
        click(open);
        label("保存");
        List<AccessibilityNodeInfo> editors=new ArrayList<>();
        for(AccessibilityNodeInfo n:nodes())if(n.isEditable())editors.add(n);
        require(editors.size()==2,"Expected two edit fields");
        for(int i=0;i<2;i++){
            Bundle arg=new Bundle();
            arg.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,i==0?kg:reps);
            require(editors.get(i).performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,arg),"Set field");
        }
        click("保存");
        label(kg+" kg");
    }
    private void setup() throws Exception {
        click("开始训练"); click("选择动作"); click("卧推");
        long until=SystemClock.elapsedRealtime()+60000;
        String initial=null;
        while(initial==null && SystemClock.elapsedRealtime()<until){
            for(AccessibilityNodeInfo n:nodes()){
                String t=String.valueOf(n.getText());
                if(t.equals("0 kg") || t.equals("40 kg")){initial=t;break;}
            }
            SystemClock.sleep(100);
        }
        require(initial!=null,"Could not find initial bench weight");
        if(initial.equals("0 kg"))draft(initial,"40","8");
        label("8 次");click("记一组"); label("第 1 组　40 kg × 8");
        draft("40 kg","42.5","6");
        emit(event("fixture").put("description","First set 40 x 8; second-set draft 42.5 x 6"));
    }
    private JSONObject stored() throws Exception {
        JSONObject data=new JSONObject();
        try(Cursor c=db.rawQuery("SELECT id,started,deadline FROM Workout WHERE ended IS NULL ORDER BY id DESC LIMIT 1",null)){
            require(c.moveToFirst(),"Active workout missing");
            data.put("workout",c.getLong(0)).put("started_ms",c.getLong(1)).put("deadline_ms",c.getLong(2));
        }
        JSONArray rows=new JSONArray();
        try(Cursor c=db.rawQuery("SELECT exercise,number,kg,reps FROM Entry WHERE workout=? ORDER BY number",
                new String[]{String.valueOf(data.getLong("workout"))})){
            while(c.moveToNext())rows.put(new JSONArray().put(c.getString(0)).put(c.getInt(1)).put(c.getString(2)).put(c.getInt(3)));
        }
        return data.put("sets",rows);
    }
    private void frame(String name) throws Exception {
        JSONObject sample=event("frame").put("name",name).put("db",stored());
        long mono=SystemClock.elapsedRealtime();
        long start=System.currentTimeMillis();
        Bitmap pixels=getUiAutomation().takeScreenshot();
        long finish=System.currentTimeMillis();
        long monoFinish=SystemClock.elapsedRealtime();
        require(pixels!=null,"Display capture returned no bitmap");
        sample.put("copy_start_ms",start).put("copy_end_ms",finish)
            .put("elapsed_start_ms",mono).put("elapsed_end_ms",monoFinish)
            .put("method","UiAutomation.takeScreenshot(display pixels)");
        ByteArrayOutputStream buf=new ByteArrayOutputStream();
        pixels.compress(Bitmap.CompressFormat.PNG,100,buf);
        pixels.recycle();
        sample.put("png",Base64.encodeToString(buf.toByteArray(),Base64.NO_WRAP));
        emit(sample);
    }
    private void warmCapture() throws Exception {
        long start=System.currentTimeMillis();
        Bitmap first=getUiAutomation().takeScreenshot();
        require(first!=null,"Display capture not ready");
        first.recycle();
        emit(event("capture_warmup").put("start_ms",start).put("end_ms",System.currentTimeMillis()));
    }
    private void measure() throws Exception {
        db=SQLiteDatabase.openDatabase(getTargetContext().getDatabasePath("training.db").getPath(),null,SQLiteDatabase.OPEN_READONLY);
        if("before".equals(phase)){
            label("42.5 kg");
            warmCapture();
            JSONObject initial=stored();
            require(initial.getJSONArray("sets").length()==1,"Expected prepared workout with one set");
            AccessibilityNodeInfo button=label("记一组");
            while(button!=null && !button.isClickable())button=button.getParent();
            require(button!=null,"Record button unavailable");
            long clickWall=System.currentTimeMillis();
            require(button.performAction(AccessibilityNodeInfo.ACTION_CLICK),"Record button rejected click");
            long until=SystemClock.elapsedRealtime()+20000;
            JSONObject changed;
            do{
                changed=stored();
                if(changed.getJSONArray("sets").length()==2)break;
                SystemClock.sleep(50);
            }while(SystemClock.elapsedRealtime()<until);
            long commitWall=System.currentTimeMillis();
            long storedStart=changed.getLong("deadline_ms")-90000;
            require(changed.getJSONArray("sets").length()==2 && storedStart>=clickWall && storedStart<=commitWall,"90-second deadline outside commit bracket");
            emit(event("record").put("click_start_ms",clickWall).put("commit_observed_ms",commitWall).put("db",changed));
        }else{
            require("after".equals(phase),"Unknown phase");
            emit(event("reopened").put("db",stored()));
            // Accessibility only gates readiness. The PNG and its copy bracket are the measured observation.
            label("第 2 组　42.5 kg × 6");
            warmCapture();
        }
        SystemClock.sleep(1300);
        frame(phase+"-1");
        SystemClock.sleep(2000);
        frame(phase+"-2");
        if("before".equals(phase)){
            emit(event("await_force_stop"));
            SystemClock.sleep(100000);
            throw new AssertionError("Host did not force-stop the running process");
        }
    }
    @Override public void onStart() {
        Bundle result=new Bundle();
        int code=-1;
        try {

            emit(event("starting"));
            Intent launch=getTargetContext().getPackageManager().getLaunchIntentForPackage("local.training.log");
            require(launch!=null,"No launcher activity");
            startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_CLEAR_TASK));
            if("finish_fixture".equals(phase)){
                label("第 2 组　42.5 kg × 6");click("结束训练");click("确认结束");label("开始训练");
            }else if("setup".equals(phase))setup();else measure();
            emit(event("complete"));
        }catch(Throwable t){result.putString("failure",android.util.Log.getStackTraceString(t));code=0;}
        finally{if(db!=null)db.close();}
        finish(code,result);
    }
}

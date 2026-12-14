package local.training.qa;

import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.graphics.Rect;
import android.graphics.Bitmap;
import java.io.*;
import java.util.*;

public final class Flow extends Instrumentation {
    private UiAutomation ui;
    private final String pkg = "local.training.log";
    private final StringBuilder report = new StringBuilder();
    private String stage;

    public void onCreate(Bundle args) { super.onCreate(args); stage = args.getString("stage", "full"); start(); }
    private void log(String line) {
        report.append(line).append('\n');
        android.util.Log.i("TrainingAcceptance", line);
        try (FileOutputStream f = getContext().openFileOutput("steps.txt", android.content.Context.MODE_APPEND)) {
            f.write((line+"\n").getBytes("UTF-8"));
        } catch (IOException e) { throw new RuntimeException(e); }
    }
    private String shell(String command) throws Exception {
        ParcelFileDescriptor fd = ui.executeShellCommand(command);
        try (BufferedReader r = new BufferedReader(new InputStreamReader(new ParcelFileDescriptor.AutoCloseInputStream(fd)))) {
            StringBuilder out = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) out.append(line).append('\n');
            return out.toString();
        }
    }
    private void collect(AccessibilityNodeInfo node, List<AccessibilityNodeInfo> out) {
        if (node == null) return;
        out.add(node);
        for (int i = 0; i < node.getChildCount(); i++) collect(node.getChild(i), out);
    }
    private List<AccessibilityNodeInfo> nodes() {
        List<AccessibilityNodeInfo> list = new ArrayList<>();
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        if (root == null) {
            for (AccessibilityWindowInfo window : ui.getWindows()) {
                AccessibilityNodeInfo candidate = window.getRoot();
                if (candidate != null && pkg.contentEquals(String.valueOf(candidate.getPackageName()))) {
                    root = candidate;
                    break;
                }
            }
        }
        collect(root, list);
        return list;
    }
    private String visible() {
        StringBuilder out = new StringBuilder();
        for (AccessibilityNodeInfo n : nodes()) if (n.getText() != null) out.append(n.getText()).append(" | ");
        return out.toString();
    }
    private AccessibilityNodeInfo find(String query) {
        for (AccessibilityNodeInfo n : nodes()) {
            if (query.equals(String.valueOf(n.getText())) || query.equals(String.valueOf(n.getContentDescription()))) return n;
        }
        return null;
    }
    private AccessibilityNodeInfo waitFor(String query) {
        long until = SystemClock.elapsedRealtime() + 60000;
        do {
            AccessibilityNodeInfo n = find(query);
            if (n != null) return n;
            SystemClock.sleep(100);
        } while (SystemClock.elapsedRealtime() < until);
        throw new AssertionError("missing " + query + "; screen " + visible());
    }
    private void touch(Rect box) {
        long time = SystemClock.uptimeMillis();
        for (int action : new int[]{ MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP }) {
            MotionEvent ev = MotionEvent.obtain(time, SystemClock.uptimeMillis(), action, box.centerX(), box.centerY(), 0);
            ev.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            ui.injectInputEvent(ev, true);
            ev.recycle();
        }
    }
    private void click(String text) {
        AccessibilityNodeInfo n = waitFor(text);
        Rect rect = new Rect();
        n.getBoundsInScreen(rect);
        while (n != null && !n.isClickable()) n = n.getParent();
        if (n == null || !n.performAction(AccessibilityNodeInfo.ACTION_CLICK)) touch(rect);
    }
    private boolean enabled(String text) {
        AccessibilityNodeInfo n = waitFor(text);
        while (n != null && !n.isClickable()) n = n.getParent();
        return n != null && n.isEnabled();
    }
    private void capture(String name) throws Exception {
        Bitmap shot = ui.takeScreenshot();
        try (FileOutputStream out = getContext().openFileOutput(name+".png",0)) {
            if (shot == null || !shot.compress(Bitmap.CompressFormat.PNG,100,out)) throw new IOException("screenshot failed");
        }
        log(name + "  " + visible());
    }
    private void field(int index, String text) {
        List<AccessibilityNodeInfo> fields = new ArrayList<>();
        for (AccessibilityNodeInfo n : nodes()) if (n.isEditable()) fields.add(n);
        if (index >= fields.size()) throw new AssertionError("missing field " + index + ": " + visible());
        Bundle arg = new Bundle();
        arg.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,text);
        if (!fields.get(index).performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,arg)) throw new AssertionError("field rejected input");
        SystemClock.sleep(150);
    }
    private void check(boolean ok, String label) {
        if (!ok) throw new AssertionError(label + ": " + visible());
        log("PASS " + label);
    }
    private void launch() throws Exception { shell("am start -n "+pkg+"/.MainActivity"); }
    private long remaining() {
        for (AccessibilityNodeInfo n : nodes()) {
            String t = String.valueOf(n.getText());
            if (t.startsWith("休息中")) return Long.parseLong(t.replaceAll("[^0-9]",""));
        }
        return -1;
    }
    private void values(String open, String kg, String reps) {
        click(open); waitFor("保存"); field(0,kg); field(1,reps); click("保存");
    }
    private void test() throws Exception {
        if(stage.equals("photoGranted")) {verifyDirectory();return;}
        launch();
        if(stage.equals("planUi")) {planUi();return;}
        if(stage.equals("customResume")) {finishCustom();return;}
        if(stage.equals("customUi")) {customUi();return;}
        if(stage.equals("coreFinish")) {finishAndReference();return;}
        if(stage.equals("manual")) {manualPhotos();return;}
        if(stage.equals("photos")) {photos();return;}
        if(stage.equals("insights")) {insights();return;}
        if (stage.equals("validation")) {
            waitFor("第 1 组　0 kg × 8");
            check(remaining()<0,"expired deadline stays expired after force-stop");
            capture("06-expired");
            invalidValues("0 kg");
            return;
        }
        if (stage.equals("extras")) {
            waitFor("切换动作 · 深蹲");
            click("记一组"); waitFor("第 1 组　0 kg × 8");
            extras();
            return;
        }
        if (stage.equals("history")) {
            history();
            return;
        }
        Rect record = new Rect();
        if(stage.equals("coreContinue")){
            waitFor("第 1 组　40 kg × 8");
            waitFor("记一组").getBoundsInScreen(record);
            check(find("卧推  /  第 2 组")!=null && find("40 kg")!=null && find("8 次")!=null,"first set survived previous renderer exit and draft retained");
        } else {
        click("开始训练"); click("选择动作"); click("卧推");
        values("0 kg","40","8");
        waitFor("40 kg");

        waitFor("记一组").getBoundsInScreen(record);
        touch(record); touch(record);
        waitFor("第 1 组　40 kg × 8");
        SystemClock.sleep(750);
        check(find("卧推  /  第 2 组") != null && find("40 kg") != null && find("8 次") != null && remaining()>0,"double tap saves one set, retains draft and starts rest");
        }
        touch(record);
        waitFor("第 2 组　40 kg × 8");
        check(shell("dumpsys input_method").contains("mInputShown=false"),"single tap while resting logs second set without IME");
        values("修改","42.5","6");
        waitFor("第 2 组　42.5 kg × 6");
        capture("01-corrected");
        SystemClock.sleep(2300);
        long before = remaining();
        long stopped = SystemClock.elapsedRealtime();
        shell("am force-stop "+pkg);
        SystemClock.sleep(2200);
        launch();
        waitFor("第 2 组　42.5 kg × 6");
        waitFor("第 1 组　40 kg × 8");
        long after = remaining();
        long elapsed = (SystemClock.elapsedRealtime()-stopped)/1000;
        check(after>0 && after<before && Math.abs(before-after-elapsed)<=3,"force-stop restored both sets and deadline ("+before+" -> "+after+" seconds, elapsed "+elapsed+")");
        capture("02-restored");
        if(stage.equals("core") || stage.equals("coreContinue")) {
            click("结束训练"); click("确认结束"); waitFor("开始训练");
            log("PASS core and check-in"); return;
        }
        history();
    }
    private void history() throws Exception {
        if (find("训练历史")==null) {
            click("结束训练"); click("确认结束");
        }
        click("训练历史");
        long limit = SystemClock.elapsedRealtime()+10000;
        String row = null;
        do {
            for (AccessibilityNodeInfo n : nodes()) if (String.valueOf(n.getText()).contains("查看记录")) row=n.getText().toString();
            if (row==null) SystemClock.sleep(150);
        } while(row==null && SystemClock.elapsedRealtime()<limit);
        if(row==null) throw new AssertionError("missing history");
        click(row); waitFor("卧推 · 第 2 组　42.5 kg × 6"); capture("03-history");
        click("返回"); waitFor("训练历史"); click("返回"); click("开始训练"); click("选择动作"); click("卧推");
        waitFor("上次成绩 · 第 1 组　40 kg × 8"); waitFor("40 kg"); waitFor("8 次");
        click("记一组"); waitFor("上次成绩 · 第 2 组　42.5 kg × 6");
        check(find("40 kg")!=null && find("8 次")!=null,"second draft follows current first set while reference is historical second set");
        SystemClock.sleep(800); click("记一组"); waitFor("上次末组 · 第 2 组　42.5 kg × 6"); capture("04-last-reference");
        click("切换动作 · 卧推"); click("深蹲"); waitFor("暂无上次成绩"); waitFor("0 kg");
        check(find("第 1 组　40 kg × 8")==null,"squat has no bench entries or reference");
        extras();
    }
    private void insights() throws Exception {
        Calendar first=Calendar.getInstance();
        first.setFirstDayOfWeek(Calendar.MONDAY); first.set(Calendar.DAY_OF_WEEK,Calendar.MONDAY);
        first.add(Calendar.DATE,-7);
        java.text.SimpleDateFormat fmt=new java.text.SimpleDateFormat("yyyy-MM-dd",Locale.US);
        String monday=fmt.format(first.getTime());
        click("日报与周报");click("选择打卡日期");click(monday);
        waitFor("训练量　575 kg");waitFor("总次数　26 次");capture("07-day");
        click("日报");click("周报");waitFor("训练量　800 kg");waitFor("总次数　31 次");capture("08-week");
        click("返回");click("训练曲线");click("卧推");waitFor("深蹲");if(find("验收推举")==null)shell("input swipe 100 630 100 240 220");click("验收推举");
        waitFor("最高重量 (kg)　45");capture("09-trend");
        // Tap the left-most date on the first plot to display that day's sets.
        AccessibilityNodeInfo label=waitFor("最高重量 (kg)　45");
        Rect r=new Rect();label.getBoundsInScreen(r);
        Rect target=new Rect(r.left+5,r.bottom+20,r.left+7,r.bottom+22);
        touch(target);waitFor("最高重量 (kg)　42.5");capture("10-trend-detail");
        click("返回");click("身体数据");click("选择测量记录");click(monday);
        waitFor("70.1");capture("11-body-history");click("返回");
        log("PASS expanded report, date-aligned curves, chart tap and body-history screens");
    }
    private void planUi() throws Exception {
        click("轮换与模板");click("当日类型 · 拉");click("推");waitFor("当日类型 · 推");
        click("添加动作");click("硬拉");waitFor("硬拉");capture("20-edited-template");
        click("返回");click("开始训练");click("推 · 本次安排");waitFor("硬拉");capture("21-inherited-plan");
        click("换动作");click("深蹲");waitFor("深蹲");click("移除");
        click("返回");click("结束训练");click("确认结束");click("轮换与模板");
        waitFor("卧推");waitFor("肩推");waitFor("硬拉");capture("22-template-retained");
        log("PASS edited push template applied to next session and survived session-only replacement and removal");
    }
    private void customUi() throws Exception {
        waitFor("第 2 组　42.5 kg × 6");
        click("切换动作 · 卧推");click("自定义动作");waitFor("保存并选择");field(0,"验收自重");click("保存并选择");
        waitFor("切换动作 · 验收自重");click("增加次数");waitFor("9 次");click("记一组");waitFor("第 1 组　0 kg × 9");
        finishCustom();
    }
    private void finishCustom() throws Exception {
        waitFor("第 1 组　0 kg × 9");
        if(remaining()>0){
            click("跳过休息");long until=SystemClock.elapsedRealtime()+12000;
            while(remaining()>0 && SystemClock.elapsedRealtime()<until)SystemClock.sleep(200);
            check(remaining()<1,"skip rest on custom bodyweight set");
        }
        capture("17-bodyweight");
        click("推 · 本次安排");click("本次类型 · 推");click("腿");waitFor("本次类型 · 腿");
        waitFor("卧推 · 2 组");waitFor("验收自重 · 1 组");capture("18-session-change");
        click("返回");click("结束训练");click("确认结束");waitFor("开始训练");click("训练历史");
        String title=null;long until=SystemClock.elapsedRealtime()+30000;
        do{for(AccessibilityNodeInfo n:nodes()){String t=String.valueOf(n.getText());if(t.contains("查看记录")){title=t;break;}}SystemClock.sleep(150);}while(title==null && SystemClock.elapsedRealtime()<until);
        if(title==null)throw new AssertionError("Missing history");click(title);
        waitFor("卧推 · 第 2 组　42.5 kg × 6");waitFor("验收自重 · 第 1 组　0 kg × 9");capture("19-session-history");
        log("PASS custom exercise, bodyweight, session-only type switch and original ownership in finished history");
    }
    private void finishAndReference() throws Exception {
        waitFor("第 2 组　42.5 kg × 6");waitFor("第 1 组　40 kg × 8");capture("02-restored");
        click("结束训练");click("确认结束");waitFor("开始训练");check(true,"finished bench session and returned to check-in");
        click("开始训练");click("选择动作");click("卧推");
        waitFor("上次成绩 · 第 1 组　40 kg × 8");waitFor("40 kg");waitFor("8 次");
        click("记一组");waitFor("上次成绩 · 第 2 组　42.5 kg × 6");
        check(find("40 kg")!=null && find("8 次")!=null,"second draft retains current set with previous session reference");
        SystemClock.sleep(800);click("记一组");waitFor("上次末组 · 第 2 组　42.5 kg × 6");
        long before=remaining();long start=SystemClock.elapsedRealtime();
        shell("am force-stop "+pkg);launch();waitFor("上次末组 · 第 2 组　42.5 kg × 6");
        long after=remaining(),elapsed=(SystemClock.elapsedRealtime()-start)/1000;
        check(before>0 && after>0 && after<before && Math.abs(before-after-elapsed)<=5,"live deadline restored "+before+" -> "+after+" seconds after "+elapsed+" seconds");
        capture("04-last-reference");
        click("切换动作 · 卧推");click("深蹲");waitFor("暂无上次成绩");waitFor("0 kg");
        check(find("第 1 组　40 kg × 8")==null,"squat isolated from bench");
        click("结束训练");click("确认结束");waitFor("开始训练");
    }
    private void manualPhotos() throws Exception {
        if(find("结束训练")!=null){click("结束训练");click("确认结束");}
        click("训练照片");click("系统照片多选");
        AccessibilityNodeInfo first=waitFor("manual-one.jpg");
        Rect firstBounds=new Rect();first.getBoundsInScreen(firstBounds);
        shell("input swipe "+firstBounds.centerX()+" "+firstBounds.centerY()+" "+firstBounds.centerX()+" "+firstBounds.centerY()+" 900");
        click("manual-two.jpg");
        long until=SystemClock.elapsedRealtime()+30000;
        boolean selected=false;
        do {
            for(AccessibilityNodeInfo n:nodes()){
                String name=String.valueOf(n.getText()),desc=String.valueOf(n.getContentDescription());
                if(name.equalsIgnoreCase("open") || desc.equalsIgnoreCase("open") || name.equalsIgnoreCase("select")){
                    click(name.equals("null") ? desc : name);selected=true;break;
                }
            }
            if(!selected)SystemClock.sleep(300);
        }while(!selected && SystemClock.elapsedRealtime()<until);
        if(!selected)throw new AssertionError("Missing confirmation: "+visible());
        waitFor("manual-one.jpg · 拍摄日");waitFor("manual-two.jpg · 拍摄日");capture("15-manual-selection");
        shell("am force-stop "+pkg);launch();click("训练照片");
        waitFor("manual-two.jpg · 拍摄日");click("manual-one.jpg · 拍摄日");waitFor("关闭");SystemClock.sleep(2000);
        capture("16-manual-reopened");log("PASS two individually selected synthetic photos persisted across force-stop");
    }
    private void photos() throws Exception {
        click("训练照片");
        click("选择照片目录");
        waitFor("Show roots");
        log("Directory picker " + visible());
        // The isolated API 28 test image runs the English DocumentsUI.
        if(find("Pictures")==null){
            AccessibilityNodeInfo drawer=find("Show roots");
            if(drawer!=null)click("Show roots");
            SystemClock.sleep(700);
            log("Storage roots " + visible());
            boolean opened=false;
            for(AccessibilityNodeInfo node:nodes()){
                String title=String.valueOf(node.getText());
                if(title.contains("Standard PC") || title.contains("Internal") || title.contains("QEMU")){
                    click(title);opened=true;break;
                }
            }
            if(!opened && find("Pictures")==null)throw new AssertionError("Storage root unavailable: "+visible());
        }
        click("Pictures");click("TrainingFixtures");
        SystemClock.sleep(800);log("Fixture directory " + visible());
        for(AccessibilityNodeInfo node:nodes()){
            String val=String.valueOf(node.getText());
            if(val.toUpperCase(Locale.ROOT).startsWith("SELECT") || val.toUpperCase(Locale.ROOT).startsWith("USE THIS FOLDER")){
                click(val);break;
            }
        }
        SystemClock.sleep(800);
        if(find("Allow")!=null)click("Allow");
        if(find("ALLOW")!=null)click("ALLOW");
        verifyDirectory();
    }
    private void verifyDirectory() throws Exception {
        waitFor("baseline.jpg · 拍摄日");waitFor("2026-11-01");capture("12-photo-directory");
        shell("cp /data/local/tmp/fitqa-refresh.jpg /sdcard/Pictures/TrainingFixtures/refresh.jpg");
        shell("touch -t 202611031200 /sdcard/Pictures/TrainingFixtures/refresh.jpg");
        click("刷新照片");waitFor("refresh.jpg · 修改日");waitFor("2026-11-03");
        click("baseline.jpg · 拍摄日");waitFor("关闭");SystemClock.sleep(800);capture("13-photo-preview");click("关闭");
        shell("am force-stop "+pkg);launch();click("训练照片");waitFor("refresh.jpg · 修改日");
        capture("14-photo-persistence");
        click("管理授权");waitFor("读取授权");for(AccessibilityNodeInfo node:nodes()){
            String val=String.valueOf(node.getText());if(val.contains("TrainingFixtures")){click(val);break;}
        }
        click("完成");waitFor("目录 0 个 · 单张授权 0 个");
        click("系统照片多选");SystemClock.sleep(1200);
        shell("input keyevent 4");waitFor("已取消选择");click("返回");waitFor("开始训练");
        log("PASS directory selection, refresh, preview, persistence, revoke and picker cancellation");
    }
    private void extras() throws Exception {
        click("跳过休息");
        long limit = SystemClock.elapsedRealtime() + 10000;
        while (remaining() >= 0 && SystemClock.elapsedRealtime() < limit) SystemClock.sleep(150);
        check(remaining()<0,"skip rest");
        click("切换动作 · 深蹲"); click("自定义动作"); waitFor("保存并选择"); field(0,"俯卧撑"); click("保存并选择");
        waitFor("切换动作 · 俯卧撑"); click("增加次数"); waitFor("9 次"); click("减少次数"); waitFor("8 次");
        click("增加重量"); waitFor("2.5 kg"); click("减少重量"); waitFor("0 kg");
        click("记一组"); waitFor("第 1 组　0 kg × 8"); capture("05-bodyweight");
        click("切换动作 · 俯卧撑"); click("卧推"); waitFor("上次末组 · 第 2 组　42.5 kg × 6");
        invalidValues("40 kg");
        waitFor("记一组"); click("记一组"); waitFor("第 3 组　40 kg × 8");
        shell("am force-stop "+pkg); SystemClock.sleep(92000);
        launch(); waitFor("卧推  /  第 4 组");
        check(remaining()<0,"expired deadline stays expired after force-stop");
        log("PASS full scenario");
    }
    private void invalidValues(String weight) {
        click(weight); waitFor("保存");
        field(0,"-1"); waitDisabled("negative kg rejected");
        field(0,"0"); field(1,"0"); waitDisabled("zero repetitions rejected");
        field(1,"1.5"); waitDisabled("fractional repetitions rejected");
        click("取消");
    }
    private void waitDisabled(String label) {
        long limit=SystemClock.elapsedRealtime()+8000;
        while (enabled("保存") && SystemClock.elapsedRealtime()<limit) SystemClock.sleep(100);
        check(!enabled("保存"),label);
    }
    public void onStart() {
        ui = getUiAutomation();
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        ui.setServiceInfo(info);
        Bundle result = new Bundle();
        int code = -1;
        try { test(); } catch(Throwable t) { log(android.util.Log.getStackTraceString(t)); code=0; }
        result.putString("stream",report.toString());
        finish(code,result);
    }
}

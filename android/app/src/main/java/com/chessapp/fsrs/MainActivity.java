package com.chessapp.fsrs;

import android.graphics.Color;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private void applyDarkSystemBars() {
        int darkBg = Color.parseColor("#0e1014");
        getWindow().getDecorView().setBackgroundColor(darkBg);
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(StockfishPlugin.class);
        registerPlugin(FsrsOptimizerPlugin.class);
        registerPlugin(AlliePlugin.class);
        super.onCreate(savedInstanceState);
        int darkBg = Color.parseColor("#0e1014");
        EdgeToEdge.enable(
            this,
            SystemBarStyle.dark(darkBg),
            SystemBarStyle.dark(darkBg)
        );
        applyDarkSystemBars();
        getWindow().getDecorView().post(this::applyDarkSystemBars);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyDarkSystemBars();
        }
    }
}

/**
 * @file echo-view/components/TopSongsStage/index.tsx
 * @description 「最常听的歌」TOP3 封面舞台（T45）。
 *
 * 视觉参考无界的月度报告：冠军居中放大，二三名在两侧缩小并轻微倾斜，
 * 形成有层次的三联画面。纯展示，不触发播放（回响页只负责看数据）。
 */
import CoverImage from "../CoverImage";

interface ITopSongsStageProps {
    /** 前三首歌（顺序即名次，可能不足 3 首） */
    songs: IEcho.IEchoSongStat[];
    /** 期间总播放次数（算占比） */
    playCount: number;
    /** 点击封面/卡片时播放这首歌 */
    onPlay?: (song: IEcho.IEchoSongStat) => void;
}

/** 名次英文后缀 */
const ORDINALS = ["1st", "2nd", "3rd", "4th"];

/**
 * 占比文案。
 *
 * @param count 该曲播放次数
 * @param total 总播放次数
 * @returns "占 12%"；除数为 0 返回 null
 */
function ratioText(count: number, total: number): string | null {
    if (total <= 0) {
        return null;
    }
    const ratio = Math.round((count / total) * 100);
    return ratio > 0 ? `占 ${ratio}%` : null;
}

/**
 * TOP3 舞台。
 *
 * @param props 属性
 */
export default function TopSongsStage(props: ITopSongsStageProps) {
    const { songs, playCount, onPlay } = props;
    if (songs.length === 0) {
        return <div className="echo-stage echo-stage--empty">这段时间还没有播放记录</div>;
    }

    /** DOM 顺序：左（二名）→ 中（一名）→ 右（三名） */
    const order = [1, 0, 2].filter((index) => index < songs.length);

    return (
        <div className="echo-stage" data-count={songs.length}>
            {order.map((songIndex, position) => {
                const song = songs[songIndex];
                const ratio = ratioText(song.count, playCount);
                return (
                    <article
                        className="echo-stage__card"
                        data-rank={songIndex + 1}
                        data-clickable={onPlay ? "true" : "false"}
                        key={`${song.platform}-${song.musicId}`}
                        style={{ animationDelay: `${position * 70}ms` }}
                        onClick={onPlay ? () => onPlay(song) : undefined}
                    >
                        <div className="echo-stage__cover">
                            <CoverImage artwork={song.artwork} variant="song" />
                            <span className="echo-stage__rank">{ORDINALS[songIndex]}</span>
                        </div>
                        <div className="echo-stage__meta">
                            <span className="echo-stage__title" title={song.title}>
                                {song.title}
                            </span>
                            <span className="echo-stage__artist" title={song.artist}>
                                {song.artist}
                            </span>
                            <span className="echo-stage__stat">
                                {song.count} 次
                                {ratio ? <em> · {ratio}</em> : null}
                            </span>
                        </div>
                    </article>
                );
            })}
        </div>
    );
}

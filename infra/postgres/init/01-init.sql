-- WallpaperDB PostgreSQL Initialization Script
-- Creates separate databases for each service

-- Create database for the ingestor service
CREATE DATABASE wallpaperdb_ingestor;

-- Create database for the asset service
CREATE DATABASE wallpaperdb_media;

-- Create database for the tags service
CREATE DATABASE wallpaperdb_tags;

-- Create database for the wallpaper service
CREATE DATABASE wallpaperdb_wallpaper;

-- Create database for the color extractor service
CREATE DATABASE wallpaperdb_color_extractor;

-- Create database for the user service
CREATE DATABASE wallpaperdb_user;

-- Grant all privileges to the wallpaperdb user on all service databases
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_ingestor TO wallpaperdb;
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_media TO wallpaperdb;
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_tags TO wallpaperdb;
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_wallpaper TO wallpaperdb;
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_color_extractor TO wallpaperdb;
GRANT ALL PRIVILEGES ON DATABASE wallpaperdb_user TO wallpaperdb;
